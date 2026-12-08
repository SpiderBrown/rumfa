// Bulk reading of IReV sheets at half price (Anthropic's Batch API), for runs started in Rumfa Console: an accuracy
// test on a ward or LGA, or a past election. A run is prepared (sheets fetched, requests built and sent in batches),
// then collected once Anthropic has read them all (usually within the hour, at most 24 hours).

import type Anthropic from '@anthropic-ai/sdk';
import type { ResultFigures } from '../../shared';
import { workerConfig as config } from '../config';
import { json, log, one, q } from '../context';
import { anthropic, parseSheetMessage, sheetParams } from './claude-reader';
import { actualCostUsd } from './cost';
import type { ParsedSheet } from './ec8a-parser';
import { irevSheetBytes, partiesOf, saveIrevReading, sheetIsClean, sheetIssues } from './pipeline';

// Anthropic allows 100,000 requests or 256 MB per batch; photos make requests big, so batches stay well under that
const MAX_REQUESTS = 200;
const MAX_BYTES = 150 * 1024 * 1024;

interface Run {
  id: string; election_id: string; area_code: string; purpose: 'accuracy' | 'baseline'; model: string; effort: 'low' | 'medium' | 'high';
  status: string; anthropic_batches: string[]; counts: Record<string, unknown>;
}

/** What differs between a reading and figures a person confirmed (same keys as figures_diff in the database) */
export function figuresDiff(a: ResultFigures, b: ResultFigures): string[] {
  const out: string[] = [];
  for (const k of ['registered', 'accredited', 'rejected', 'totalValid'] as const) if (Number(a[k]) !== Number(b[k])) out.push(k);
  for (const p of new Set([...Object.keys(a.votes ?? {}), ...Object.keys(b.votes ?? {})])) {
    if (Number(a.votes?.[p] ?? 0) !== Number(b.votes?.[p] ?? 0)) out.push(`votes.${p}`);
  }
  return out.sort();
}

/** Why a reading would go to a person: grouped for the report */
export function reviewReason(parsed: ParsedSheet, pu: string): string | null {
  if (sheetIsClean(parsed, pu)) return null;
  if (parsed.sheetPuCode && parsed.sheetPuCode !== pu) return 'other_unit';
  if (parsed.missing.length) return 'not_read';
  if (sheetIssues(parsed).length) return 'sums';
  return 'unsure';
}

/** One step for every open run: prepare a queued one, collect submitted ones, stop cancelled ones. Returns work done. */
export async function processBatchRuns(): Promise<number> {
  let n = 0;
  const run = await one<Run>(
    `update public.ocr_batch_runs set status = 'preparing' where id = (
       select id from public.ocr_batch_runs where status = 'queued' order by created_at limit 1 for update skip locked) returning *`);
  if (run) { await prepare(run).catch((e) => fail(run.id, e)); n++; }
  for (const r of await q<Run>(`select * from public.ocr_batch_runs where status = 'submitted' order by submitted_at`)) {
    await collect(r).catch((e) => log('batch', `run ${r.id}: ${(e as Error).message}`));
    n++;
  }
  // Cancelled in Console after it was sent: stop Anthropic's side too (what was already read is still billed)
  for (const r of await q<Run>(`select * from public.ocr_batch_runs where status = 'cancelled' and cardinality(anthropic_batches) > 0
                                  and not coalesce((counts->>'stopped')::boolean, false)`)) {
    for (const id of r.anthropic_batches) await anthropic().messages.batches.cancel(id).catch(() => undefined);
    await q(`update public.ocr_batch_runs set counts = counts || '{"stopped": true}' where id = $1`, [r.id]);
  }
  return n;
}

async function fail(id: string, e: unknown) {
  log('batch', `run ${id} failed: ${(e as Error).message}`);
  await q(`update public.ocr_batch_runs set status = 'failed', error = $2, finished_at = now() where id = $1`, [id, (e as Error).message.slice(0, 500)]);
}

/** Fetch each sheet, build its request, send them in batches of MAX_REQUESTS / MAX_BYTES */
async function prepare(run: Run) {
  if (!config.ocr.anthropicApiKey && !process.env.ANTHROPIC_API_KEY) throw new Error('Set ANTHROPIC_API_KEY on the worker to read sheets with Claude');
  const parties = await partiesOf(run.election_id);
  if (!parties.length) throw new Error('This election has no ballot (parties) in Rumfa yet');
  const items = await q<{ pu_code: string }>(`select pu_code from public.ocr_batch_items where run_id = $1 and status = 'pending' order by pu_code`, [run.id]);
  let requests: Anthropic.Messages.Batches.BatchCreateParams.Request[] = [];
  let pus: string[] = [];
  let bytes = 0;
  const send = async () => {
    if (!requests.length) return;
    const b = await anthropic().messages.batches.create({ requests });
    await q(`update public.ocr_batch_runs set anthropic_batches = anthropic_batches || $2::text where id = $1`, [run.id, b.id]);
    await q(`update public.ocr_batch_items set status = 'submitted' where run_id = $1 and pu_code = any($2)`, [run.id, pus]);
    log('batch', `run ${run.id}: sent ${requests.length} sheets (${b.id})`);
    requests = []; pus = []; bytes = 0;
  };
  for (const it of items) {
    // Cancelled in Console while sheets were being fetched: stop here
    const cur = await one(`select status from public.ocr_batch_runs where id = $1`, [run.id]);
    if (cur?.status !== 'preparing') return send();
    try {
      const sheet = await irevSheetBytes(run.election_id, it.pu_code);
      const params = sheetParams(sheet.bytes, sheet.contentType, parties, run.model, run.effort);
      const size = Math.ceil(sheet.bytes.length * 4 / 3) + 20_000;
      if (requests.length >= MAX_REQUESTS || bytes + size > MAX_BYTES) await send();
      requests.push({ custom_id: it.pu_code, params });
      pus.push(it.pu_code);
      bytes += size;
    } catch (e) {
      await q(`update public.ocr_batch_items set status = 'failed', error = $3 where run_id = $1 and pu_code = $2`,
        [run.id, it.pu_code, `Couldn't fetch the sheet: ${(e as Error).message}`.slice(0, 500)]);
    }
  }
  await send();
  const [{ sent }] = await q(`select count(*) filter (where status = 'submitted')::int as sent from public.ocr_batch_items where run_id = $1`, [run.id]);
  if (!sent) throw new Error('No sheet could be fetched for this area');
  await q(`update public.ocr_batch_runs set status = 'submitted', submitted_at = now() where id = $1 and status = 'preparing'`, [run.id]);
}

/** When every batch of the run has ended: read the answers, check them, save (past election) or compare (accuracy) */
async function collect(run: Run) {
  const client = anthropic();
  const batches = await Promise.all(run.anthropic_batches.map((id) => client.messages.batches.retrieve(id)));
  const progress = batches.reduce((t, b) => ({ processing: t.processing + b.request_counts.processing,
    done: t.done + b.request_counts.succeeded + b.request_counts.errored + b.request_counts.expired + b.request_counts.canceled }), { processing: 0, done: 0 });
  if (batches.some((b) => b.processing_status !== 'ended')) {
    await q(`update public.ocr_batch_runs set counts = counts || $2 where id = $1`, [run.id, json(progress)]);
    return;
  }
  const parties = await partiesOf(run.election_id);
  const truths = new Map((await q<{ pu_code: string; truth: ResultFigures | null }>(
    `select pu_code, truth from public.ocr_batch_items where run_id = $1`, [run.id])).map((r) => [r.pu_code, r.truth]));
  const usage = { input_tokens: 0, output_tokens: 0 };
  const provider = `claude-batch:${run.model}`;
  for (const id of run.anthropic_batches) {
    for await (const r of await client.messages.batches.results(id)) {
      const pu = r.custom_id;
      if (r.result.type !== 'succeeded') {
        const why = r.result.type === 'errored' ? `Anthropic: ${r.result.error?.error?.type ?? 'error'}` : `Anthropic: ${r.result.type}`;
        await q(`update public.ocr_batch_items set status = 'failed', error = $3 where run_id = $1 and pu_code = $2`, [run.id, pu, why]);
        continue;
      }
      usage.input_tokens += r.result.message.usage.input_tokens ?? 0;
      usage.output_tokens += r.result.message.usage.output_tokens ?? 0;
      let parsed: ParsedSheet;
      try { parsed = parseSheetMessage(r.result.message, parties); } catch (e) {
        await q(`update public.ocr_batch_items set status = 'failed', error = $3 where run_id = $1 and pu_code = $2`, [run.id, pu, (e as Error).message.slice(0, 500)]);
        continue;
      }
      const reason = reviewReason(parsed, pu);
      const truth = truths.get(pu);
      const diff = truth ? figuresDiff(parsed.figures, truth) : null;
      await q(
        `update public.ocr_batch_items set status = $3, reading = $4, issues = $5, truth_diff = $6, error = null where run_id = $1 and pu_code = $2`,
        [run.id, pu, reason ? 'needs_review' : 'read', json({ ...parsed, reason }), json(sheetIssues(parsed)), diff]);
      if (run.purpose === 'baseline') {
        const { version } = (await one(`select greatest(1, cardinality(seen_doc_ids)) as version from public.irev_availability where election_id = $1 and pu_code = $2`,
          [run.election_id, pu])) ?? { version: 1 };
        await saveIrevReading(run.election_id, pu, version, parsed, provider, { keepConfirmed: true });
      }
    }
  }
  const [c] = await q(
    `select count(*) filter (where status = 'read')::int as read, count(*) filter (where status = 'needs_review')::int as needs_review,
            count(*) filter (where status = 'failed')::int as failed,
            count(*) filter (where truth is not null and status <> 'failed')::int as with_truth,
            count(*) filter (where truth is not null and status <> 'failed' and cardinality(truth_diff) = 0)::int as truth_match,
            -- the one that matters most: accepted without a person, but a person's figures say otherwise
            count(*) filter (where status = 'read' and truth is not null and cardinality(truth_diff) > 0)::int as accepted_wrong,
            count(*) filter (where reading->>'reason' = 'not_read')::int as reason_not_read,
            count(*) filter (where reading->>'reason' = 'sums')::int as reason_sums,
            count(*) filter (where reading->>'reason' = 'unsure')::int as reason_unsure,
            count(*) filter (where reading->>'reason' = 'other_unit')::int as reason_other_unit
       from public.ocr_batch_items where run_id = $1`, [run.id]);
  await q(`update public.ocr_batch_runs set status = 'done', finished_at = now(), counts = $2, usage = $3, cost_usd = $4 where id = $1 and status = 'submitted'`,
    [run.id, json({ ...c, ...progress }), json(usage), actualCostUsd(run.model, usage, true)]);
  log('batch', `run ${run.id} done: ${c.read} read, ${c.needs_review} to review, ${c.failed} failed`);
}
