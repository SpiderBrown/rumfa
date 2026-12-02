-- Where reports were made, what the photos say about themselves, and two small owner actions.
--
-- 1. field_geotags: the phone's location when an agent or coordinator made a report (issue, result, figures,
--    live count, call request, message). Used to pin issues on the map, to learn where each polling unit really
--    is, and to flag reports made from outside the person's LGA (for checking how reliable they are).
-- 2. media_meta: the EXIF data of every photo sent from the app (sheet photos, issue photos, chat photos),
--    with the phone's own location and time when the photo carries none.
-- 3. An admin may cancel their own airtime/data send while it waits for the second admin.
-- 4. Authority contacts can be deleted (marked deleted; calls keep who they were to) by the room (any of the organisation's own) or by the coordinator who added one.

create table if not exists public.field_geotags (
  id bigserial primary key,
  tenant_id uuid not null references public.tenants(id),
  volunteer_id uuid not null references public.volunteers(id),
  kind text not null,                       -- incident, incident_details, result, figures, quick, live, callback, message, checklist
  client_id uuid not null,                  -- the report's own client id (incidents.client_id, result_submissions.client_id, ...)
  pu_code text,                             -- the unit it was about (or the person's own unit)
  lat double precision not null check (lat between -90 and 90),
  lng double precision not null check (lng between -180 and 180),
  accuracy_m double precision,
  captured_at timestamptz not null,         -- when the phone read the location
  received_at timestamptz not null default now(),
  lga_code text,                            -- the LGA the person works in
  outside_lga boolean,                      -- null: no LGA outline to check against
  distance_m int,                           -- from the unit's known location, when there is one
  unique (tenant_id, client_id, kind)
);
create index if not exists field_geotags_pu on public.field_geotags (pu_code);
create index if not exists field_geotags_outside on public.field_geotags (tenant_id, received_at desc) where outside_lga;

create table if not exists public.media_meta (
  path text primary key,                    -- the stored file
  tenant_id uuid not null references public.tenants(id),
  volunteer_id uuid references public.volunteers(id),
  kind text not null,                       -- ec8a, incident, chat, irev, ...
  client_id uuid,                           -- the report it came with
  taken_at timestamptz,                     -- EXIF DateTimeOriginal, else when the app took it
  lat double precision, lng double precision,  -- EXIF GPS, else the phone's location at the time
  location_source text check (location_source in ('exif', 'phone')),
  make text, model text,                    -- the camera / phone
  width int, height int,
  source text,                              -- camera, gallery, live-camera
  exif jsonb not null default '{}'::jsonb,  -- every tag that could be read
  created_at timestamptz not null default now()
);
create index if not exists media_meta_client on public.media_meta (client_id);

alter table public.field_geotags enable row level security;
alter table public.media_meta enable row level security;
-- Written through the API only; read within the organisation (e.g. a case's reports show where each was made)
drop policy if exists field_geotags_read on public.field_geotags;
create policy field_geotags_read on public.field_geotags for select to rumfa_api using (tenant_id = app.my_tenant());
drop policy if exists media_meta_read on public.media_meta;
create policy media_meta_read on public.media_meta for select to rumfa_api using (tenant_id = app.my_tenant());

-- 3. Cancel my own send while it waits for approval
create or replace function public.approve_topup_batch(p_batch uuid, p_approve boolean) returns void
language plpgsql security definer set search_path = public as $$
declare
  b public.topup_batches;
  v_daily bigint;
  v_today bigint;
begin
  if not app.is_admin() then raise exception 'Only admins can approve'; end if;
  select * into b from public.topup_batches where id = p_batch and tenant_id = app.my_tenant() for update;
  if not found or b.status <> 'pending_approval' then raise exception 'Batch is not waiting for approval'; end if;
  if b.created_by = app.my_id() then
    -- My own send: I may take it back, but not approve it
    if p_approve then raise exception 'A second admin must approve'; end if;
    update public.topup_batches set status = 'cancelled' where id = p_batch;
    update public.topups set status = 'cancelled' where batch_id = p_batch;
    perform app.audit(b.tenant_id, 'topup_batch_withdrawn', 'topup_batch', p_batch::text, jsonb_build_object('total_ngn', b.total_ngn));
    return;
  end if;
  if not p_approve then
    update public.topup_batches set status = 'cancelled', approved_by = app.my_id(), approved_at = now() where id = p_batch;
    update public.topups set status = 'cancelled' where batch_id = p_batch;
    return;
  end if;
  v_daily := app.setting_int(b.tenant_id, 'topup_daily_cap_ngn', 50000000);
  select coalesce(sum(total_ngn), 0) into v_today from public.topup_batches
   where tenant_id = b.tenant_id and status in ('approved','sending','done') and approved_at::date = now()::date;
  if v_today + b.total_ngn > v_daily then raise exception 'Daily cap of % NGN would be exceeded', v_daily; end if;
  update public.topup_batches set status = 'approved', approved_by = app.my_id(), approved_at = now() where id = p_batch;
  perform app.audit(b.tenant_id, 'topup_batch_approved', 'topup_batch', p_batch::text, jsonb_build_object('total_ngn', b.total_ngn));
end $$;

-- 4. Delete an authority contact (the official ones Rumfa keeps for everyone can't be deleted by an organisation)
alter table public.authority_contacts drop constraint if exists authority_contacts_status_check;
alter table public.authority_contacts add constraint authority_contacts_status_check
  check (status in ('draft','pending','call_tested','verified','rejected','stale','deleted'));
create or replace function public.delete_authority_contact(p_contact uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  me public.volunteers := app.me();
  c public.authority_contacts;
begin
  select * into c from public.authority_contacts where id = p_contact and tenant_id = me.tenant_id for update;
  if not found then raise exception 'Only your organisation''s own contacts can be deleted'; end if;
  if me.role not in ('admin', 'supervisor') and c.added_by is distinct from me.id then
    raise exception 'Only the room, or the person who added it, can delete this contact';
  end if;
  -- Marked deleted, not erased: calls made to it keep who they were to
  update public.authority_contacts set status = 'deleted' where id = p_contact;
  perform app.audit(me.tenant_id, 'contact_deleted', 'authority_contact', p_contact::text, to_jsonb(c) - 'id');
end $$;
