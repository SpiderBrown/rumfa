// Election-day load test for the live count: many agents tapping over the live connection while room screens watch
// Election day, Results and Live count. Run it against a STAGING copy (its own API and database), never production:
// it creates test agents ("LOADTEST …") at real polling units of the area and writes live counts for them.
//
//   npm run build
//   node --env-file=.env.staging dist/scripts/load-live-count --api https://staging-api.example --tenant <uuid> \
//        --area 19 --agents 2000 --screens 50 --seconds 180 --tap-ms 2000 --database <staging db host> --yes
//   node --env-file=.env.staging dist/scripts/load-live-count --tenant <uuid> --cleanup --database <staging db host> --yes
//
// The database settings (DATABASE_URL / DB_*) and JWT_SECRET must be the staging API's own. While it runs, watch
// Rumfa Console → Load and health. At the end it prints how long taps took to be saved and how often screens were
// pushed new figures.
import { JwtService } from '@nestjs/jwt';
import { io, type Socket } from 'socket.io-client';
import configuration from '../config/configuration';
import { arg, flag, log, withDb, type Q } from './run';

const TAG = 'LOADTEST';
const num = (k: string, d: number) => { const v = Number(arg(k)); return Number.isFinite(v) && v > 0 ? v : d; };

async function main() {
  const tenant = arg('--tenant');
  if (!tenant || !/^[0-9a-f-]{36}$/.test(tenant)) throw new Error('Give --tenant <uuid>');
  if (!flag('--yes')) throw new Error('This writes test agents and live counts. Run it against staging only, and add --yes.');
  if (process.env.NODE_ENV === 'production') throw new Error('NODE_ENV is production: not running a load test here.');
  const { db } = configuration();
  const where = db.url ? new URL(db.url).host : `${db.host}:${db.port}/${db.database}`;
  log('load', `database ${where}`);
  // Say which database out loud: an .env pointing at production by mistake stops here
  if (arg('--database') !== where) throw new Error(`Add --database ${where} to confirm this is the staging database (never production).`);
  if (flag('--cleanup')) return withDb((q) => cleanup(q, tenant));

  const api = (arg('--api') ?? '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(api)) throw new Error('Give --api <the staging API address>');
  if (/prod/i.test(api)) throw new Error(`${api} looks like production: not running a load test there.`);
  const area = arg('--area') ?? '19';
  if (!/^\d{2}(-\d{2}){0,2}$/.test(area)) throw new Error('--area is a state, LGA or ward code (e.g. 19 or 19-28)');
  const agents = Math.min(num('--agents', 500), 20_000), screens = Math.min(num('--screens', 20), 1000);
  const seconds = num('--seconds', 120), tapMs = num('--tap-ms', 2000);

  // ---- Test people (agents at units nobody real is counting, one national supervisor for the screens) ----
  let setup!: { election: string; parties: string[]; people: { id: string; sub: string; pu: string }[]; watcher: { id: string; sub: string } };
  await withDb(async (q) => { setup = await prepare(q, tenant, area, agents); });
  if (!setup) return;
  const { election, parties, people, watcher } = setup;
  log('load', `${people.length} agents in ${area}, ${screens} screens, ${seconds}s, a tap every ~${tapMs} ms each (${Math.round(people.length * 1000 / tapMs)} taps/s)`);

  const { auth } = configuration();
  const jwt = new JwtService();
  const token = (who: { id: string; sub: string }, role: string, level: string, areaCode: string) =>
    jwt.sign({ sub: who.sub, tid: tenant, mid: who.id, role, level, area: areaCode, typ: 'access' }, { secret: auth.jwtSecret, expiresIn: seconds + 900 });
  const connect = (t: string) => new Promise<Socket>((resolve, reject) => {
    const s = io(api, { path: '/live', transports: ['websocket'], auth: { token: t }, reconnection: true });
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });

  // ---- Screens: Election day, Results and Live count for the area, spread over the screens ----
  const stats = { taps: 0, failed: 0, refused: 0, ms: [] as number[], pushes: 0, bytes: 0, gaps: [] as number[] };
  const screenSockets: Socket[] = [];
  const staff = token(watcher, 'supervisor', 'national', 'NG');
  for (let i = 0; i < screens; i++) {
    const s = await connect(staff);
    const what = [{ summary: 'election-day', area }, { summary: 'results', area, election }, { summary: 'live-count', area }][i % 3];
    let last = 0;
    s.on('summary', (x) => {
      stats.pushes++; stats.bytes += JSON.stringify(x).length;
      const now = Date.now(); if (last) stats.gaps.push(now - last); last = now;
    });
    const ok = await s.emitWithAck('subscribe', what);
    if (!ok?.ok) log('load', `screen ${i} could not watch ${what.summary}`, ok);
    screenSockets.push(s);
  }

  // ---- Agents connect (200 a second, as phones would over a few minutes), then tap ----
  // (count numbers start from the time in seconds, so a later run always counts as newer; it fits the column)
  const agentSockets: { s: Socket; pu: string; seq: number; counts: Record<string, number>; busy: boolean }[] = [];
  for (let i = 0; i < people.length; i++) {
    const p = people[i];
    try { agentSockets.push({ s: await connect(token(p, 'agent', 'pu', p.pu)), pu: p.pu, seq: Math.floor(Date.now() / 1000) - 1_700_000_000, counts: {}, busy: false }); }
    catch (e) { log('load', `agent ${p.pu} could not connect: ${(e as Error).message}`); }
    if (i % 200 === 199) await new Promise((r) => setTimeout(r, 1000));
  }
  log('load', `${agentSockets.length} agents connected; counting starts`);

  const end = Date.now() + seconds * 1000;
  const tap = async (a: (typeof agentSockets)[number]) => {
    const party = parties[Math.floor(Math.random() * parties.length)];
    a.counts[party] = (a.counts[party] ?? 0) + 1;
    if (a.busy) return; // like the phone: taps made while one is on its way go with the next
    a.busy = true;
    try {
      while (true) {
        const seq = ++a.seq, t0 = Date.now();
        const r = await a.s.timeout(10_000).emitWithAck('live-count', { pu: a.pu, seq, counts: { ...a.counts }, invalid: 0 }).catch(() => null);
        stats.ms.push(Date.now() - t0);
        if (!r) stats.failed++; else if (!r.ok) { stats.refused++; if (stats.refused <= 3) log('load', 'refused', r); } else stats.taps++;
        if (seq === a.seq) break; // nothing new while it was on its way
      }
    } finally { a.busy = false; }
  };
  const timers = agentSockets.map((a) => {
    const next = () => { if (Date.now() < end) setTimeout(() => { void tap(a); next(); }, tapMs * (0.5 + Math.random())); };
    next();
  });
  void timers;

  const report = (label: string) => {
    const ms = [...stats.ms].sort((x, y) => x - y), gaps = [...stats.gaps].sort((x, y) => x - y);
    const p = (a: number[], f: number) => a.length ? a[Math.min(a.length - 1, Math.floor(a.length * f))] : 0;
    log('load', label, {
      saved: stats.taps, notAnswered: stats.failed, refused: stats.refused,
      tapMs: { p50: p(ms, 0.5), p95: p(ms, 0.95), p99: p(ms, 0.99), max: ms.at(-1) ?? 0 },
      pushes: stats.pushes, pushKB: Math.round(stats.bytes / 1024), pushGapMs: { p50: p(gaps, 0.5), p95: p(gaps, 0.95) },
    });
  };
  const every = setInterval(() => { report('so far'); stats.ms = []; stats.gaps = []; }, 10_000);
  await new Promise((r) => setTimeout(r, seconds * 1000 + 3000));
  clearInterval(every);
  report('last 10 s');
  for (const a of agentSockets) a.s.disconnect();
  for (const s of screenSockets) s.disconnect();
  log('load', `done. Remove the test agents and their counts with: --tenant ${tenant} --cleanup --database <the same> --yes`);
}

async function prepare(q: Q, tenant: string, area: string, n: number) {
  const [el] = await q(`select election_id from public.tenant_elections where tenant_id = $1 and purpose = 'live'`, [tenant]);
  if (!el) throw new Error('This client has no live election set up');
  const parties = (await q(`select party from public.election_parties where election_id = $1 order by ballot_order`, [el.election_id])).map((p) => p.party);
  if (!parties.length) throw new Error('The live election has no parties');
  // units nobody real is counting at (a test must never overwrite a real count)
  const units = (await q(
    `select p.code from public.polling_units p
      where p.code like $2 || '-%'
        and not exists (select 1 from public.live_counts l join public.volunteers v on v.id = l.volunteer_id
                         where l.tenant_id = $1 and l.pu_code = p.code and v.full_name not like '${TAG}%')
      order by p.code limit $3`, [tenant, area, n])).map((r) => r.code as string);
  if (!units.length) throw new Error(`No polling units under ${area}`);
  const phone = (i: number) => `+23471${String(90_000_000 + i).slice(-8)}`;
  for (let i = 0; i < units.length; i += 500) {
    const part = units.slice(i, i + 500);
    await q(
      `insert into public.volunteers (tenant_id, full_name, phone, role, level, area_code, status)
       select $1, '${TAG} agent ' || u, p, 'agent', 'pu', u, 'active' from unnest($2::text[], $3::text[]) x(u, p)
       on conflict (tenant_id, phone) do update set area_code = excluded.area_code, status = 'active', full_name = excluded.full_name`,
      [tenant, part, part.map((_, j) => phone(i + j))]);
  }
  await q(`insert into public.volunteers (tenant_id, full_name, phone, role, level, area_code, status)
           values ($1, '${TAG} room screen', '+2347199999999', 'supervisor', 'national', 'NG', 'active')
           on conflict (tenant_id, phone) do update set status = 'active'`, [tenant]);
  // a sign-in identity for each (as after a real sign-in), so the server's access rules treat them as the real thing
  await q(`insert into public.identities (phone) select phone from public.volunteers where tenant_id = $1 and full_name like '${TAG}%'
           on conflict (phone) do nothing`, [tenant]);
  await q(`update public.volunteers v set user_id = i.id from public.identities i
            where v.tenant_id = $1 and v.full_name like '${TAG}%' and i.phone = v.phone and v.user_id is distinct from i.id`, [tenant]);
  const people = await q(`select id, user_id as sub, area_code as pu from public.volunteers where tenant_id = $1 and full_name like '${TAG} agent %' and area_code = any($2)`, [tenant, units]);
  const [w] = await q(`select id, user_id as sub from public.volunteers where tenant_id = $1 and phone = '+2347199999999'`, [tenant]);
  return { election: el.election_id as string, parties, people, watcher: w as { id: string; sub: string } };
}

async function cleanup(q: Q, tenant: string) {
  const ids = (await q(`select id from public.volunteers where tenant_id = $1 and full_name like '${TAG}%'`, [tenant])).map((r) => r.id);
  if (!ids.length) { log('load', 'nothing to remove'); return; }
  await q(`delete from public.quick_tallies where volunteer_id = any($1)`, [ids]);
  await q(`delete from public.live_counts where volunteer_id = any($1)`, [ids]);
  const users = (await q(`select user_id from public.volunteers where id = any($1) and user_id is not null`, [ids])).map((r) => r.user_id);
  const gone = await q(`delete from public.volunteers where id = any($1) and not exists (select 1 from public.checkins c where c.volunteer_id = volunteers.id) returning id`, [ids]);
  await q(`delete from public.identities i where i.id = any($1) and not exists (select 1 from public.volunteers v where v.user_id = i.id)`, [users]).catch(() => undefined);
  log('load', `removed ${gone.length} test people and their counts`);
}

main().catch((e) => { console.error((e as Error).message); process.exitCode = 1; });
