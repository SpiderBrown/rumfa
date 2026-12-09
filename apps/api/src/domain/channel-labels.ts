import type { Db } from '../database/db.service';
import { placeName } from '../shared';

/**
 * What people see for a conversation, built from the geography and people at read time (never stored, so names
 * stay right as the geography import fills in). The apps compose the words, so they can translate them:
 *  - area team:  place ("Tudun Wada") + level, with its parents ("Gwale LGA", "Kano") and the code
 *  - case:       the problem, open or closed, and the polling unit's name
 *  - direct:     the other person's name and role
 */
export interface ChannelLabel {
  place?: string; parents?: string[]; code?: string | null;
  person?: string; role?: string;
  category?: string; categoryCode?: string; caseStatus?: 'open' | 'closed'; unit?: string | null;
  /** a case's severity (critical, high, medium, low): its colour in lists */
  severity?: string;
  /** which desk handles the kind of problem (security, legal, state, helpdesk): its filter in lists */
  desk?: string;
}
export interface ChannelSummary {
  label: ChannelLabel;
  last: { body: string | null; kind: string; sender: string | null; mine: boolean; at: string; call?: { dir: 'out' | 'in'; missed: boolean };
    /** my own last message: ✓ sent, ✓✓ reached their app, blue ✓✓ read (a direct chat; a group stays at sent) */
    tick?: 'sent' | 'delivered' | 'read' } | null;
  unread: number;
}

/** Unread counts stop here ("99+"): a busy state team can have thousands of messages. */
const UNREAD_CAP = 100;

/** Labels, last message and unread count for channels the caller may already see (ids from a row-level-secured query). */
export async function describeChannels(db: Db, me: string, ids: string[]): Promise<Map<string, ChannelSummary>> {
  if (!ids.length) return new Map();
  const rows = await db.system(
    `select c.id, c.kind, c.area_code,
            s.name as state, l.name as lga, w.name as ward,
            ps.name as p_state, pl.name as p_lga,
            other.full_name as person, other.role as person_role,
            ic.label as category, k.category as case_category, k.status as case_status, k.severity as case_severity, ic.queue_kind as case_desk, k.pu_code as case_pu, pu.name as unit,
            lm.body, lm.kind as last_kind, lm.sender_id, sv.full_name as sender, lm.created_at as last_at,
            greatest(orr.last_delivered_at, orr.last_read_at) as other_delivered, orr.last_read_at as other_read,
            lc.started_at as call_at, lc.status as call_status, lc.duration_s as call_s, lc.caller_id as call_by,
            (select count(*)::int from (select 1 from public.messages m
               where m.channel_id = c.id and m.created_at > coalesce(r.last_read_at, '-infinity') and m.sender_id is distinct from $2
               limit ${UNREAD_CAP}) x) as unread
       from public.channels c
       left join public.states s on c.kind = 'state' and s.code = c.area_code
       left join public.lgas l on c.kind = 'lga' and l.code = c.area_code
       left join public.wards w on c.kind = 'ward' and w.code = c.area_code
       left join public.states ps on c.kind in ('lga', 'ward') and ps.code = left(c.area_code, 2)
       left join public.lgas pl on c.kind = 'ward' and pl.code = left(c.area_code, 5)
       left join public.volunteers other on c.kind = 'direct' and other.id = case when c.member_a = $2 then c.member_b else c.member_a end
       left join public.cases k on k.id = c.case_id
       left join public.incident_categories ic on ic.code = k.category
       left join public.polling_units pu on pu.code = k.pu_code
       left join public.channel_reads r on r.channel_id = c.id and r.volunteer_id = $2
       left join public.channel_reads orr on c.kind = 'direct' and orr.channel_id = c.id and orr.volunteer_id = other.id
       left join lateral (select m.body, m.kind, m.sender_id, m.created_at from public.messages m
                           where m.channel_id = c.id order by m.created_at desc limit 1) lm on true
       left join public.volunteers sv on sv.id = lm.sender_id
       -- a direct chat's last call (a call opens the chat, so it may be all there is)
       left join lateral (select k.started_at, k.status, k.duration_s, k.caller_id from public.calls k
                           where c.kind = 'direct' and k.group_id is null
                             and least(k.caller_id, k.callee_id) = c.member_a and greatest(k.caller_id, k.callee_id) = c.member_b
                           order by k.started_at desc limit 1) lc on true
      where c.id = any($1)`, [ids, me]);

  const out = new Map<string, ChannelSummary>();
  for (const r of rows) {
    let label: ChannelLabel;
    if (r.kind === 'direct') label = { person: r.person ?? 'Someone', role: r.person_role ?? undefined };
    else if (r.kind === 'case') {
      label = { category: r.category ?? 'Problem', categoryCode: r.case_category ?? undefined, caseStatus: ['resolved', 'closed', 'merged'].includes(r.case_status) ? 'closed' : 'open',
        unit: r.unit ? placeName(r.unit) : null, code: r.case_pu ?? null, severity: r.case_severity ?? undefined, desk: r.case_desk ?? undefined };
    } else {
      const place = placeName(r.ward ?? r.lga ?? r.state) || r.area_code;
      const parents = r.kind === 'ward' ? [r.p_lga && `${placeName(r.p_lga)} LGA`, r.p_state && placeName(r.p_state)]
        : r.kind === 'lga' ? [r.p_state && placeName(r.p_state)] : [];
      label = { place, parents: parents.filter(Boolean) as string[], code: r.area_code };
    }
    out.set(r.id, {
      label,
      last: r.call_at && (!r.last_at || new Date(r.call_at) > new Date(r.last_at))
        ? { body: callLine(r.call_by === me, r.call_status, r.call_s), kind: 'call', sender: null, mine: false, at: r.call_at,
            // which way and whether anyone answered (the room draws it as an icon; the app keeps the 📞 text)
            call: { dir: r.call_by === me ? 'out' : 'in', missed: !['completed', 'answered', 'initiated', 'ringing'].includes(r.call_status) } }
        : r.last_at ? { body: r.body, kind: r.last_kind, sender: r.sender ?? null, mine: r.sender_id === me, at: r.last_at,
            ...(r.sender_id === me ? { tick: tickFor(r.last_at, r.other_read, r.other_delivered) } : {}) } : null,
      unread: r.unread,
    });
  }
  return out;
}

/** The same ticks the chat shows on my message: read, else reached their app, else sent */
function tickFor(at: Date | string, read: Date | string | null, delivered: Date | string | null): 'sent' | 'delivered' | 'read' {
  const t = new Date(at).getTime();
  if (read && new Date(read).getTime() >= t) return 'read';
  if (delivered && new Date(delivered).getTime() >= t) return 'delivered';
  return 'sent';
}

/** A call as the last line of a chat: "📞 You called · 2 min", "📞 Missed call" */
function callLine(mine: boolean, status: string, seconds: number | null): string {
  const talked = status === 'completed' || status === 'answered';
  const len = talked && seconds ? ` · ${seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`}` : '';
  if (!talked && !['initiated', 'ringing'].includes(status)) return mine ? '📞 No answer' : '📞 Missed call';
  return `📞 ${mine ? 'You called' : 'Called you'}${len}`;
}
