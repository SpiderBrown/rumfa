// OCR of IReV sheets and of agents' EC8A photos.

import { checkResult, figureFlags } from '../../shared';
import { workerConfig as config } from '../config';
import { json, log, one, q, storage } from '../context';
import { type ParsedSheet, parseEc8a } from './ec8a-parser';
import { type OcrProvider, ocrProvider } from './providers';
import { download } from '../irev/client';
import { prepareSheet } from '../irev/image';

/** A sheet we only have INEC's link to: fetched for reading, never stored. */
async function sheetFromLink(url: string): Promise<{ bytes: Buffer; contentType: string }> {
  const { bytes, contentType } = await download(url);
  const sheet = await prepareSheet(bytes, contentType, config.irev.maxImageWidth);
  return { bytes: sheet.bytes, contentType: sheet.contentType };
}

export async function partiesOf(electionId: string): Promise<string[]> {
  return (await q(`select party from public.election_parties where election_id = $1 order by ballot_order`, [electionId])).map((r) => r.party);
}

/** The sheet's own arithmetic, including its ballot papers when they were read (items 3, 4, 5 and 8) */
export function sheetIssues(parsed: ParsedSheet): { code: string; message: string }[] {
  const b = parsed.ballots;
  const ballotFlags = figureFlags({ ...b, rejected: parsed.figures.rejected, total_valid: parsed.figures.totalValid })
    .filter((x) => x.flag === 'ballots_unbalanced' || x.flag === 'used_mismatch')
    .map((x) => ({ code: x.flag, message: x.message }));
  return [...checkResult(parsed.figures), ...ballotFlags];
}

/** Clean enough to accept without a person: everything read, sums right, sure of every figure, the right unit. */
export function sheetIsClean(parsed: ParsedSheet, pu: string): boolean {
  return parsed.missing.length === 0 && sheetIssues(parsed).length === 0
    && parsed.minConfidence >= config.ocr.minConfidence && (!parsed.sheetPuCode || parsed.sheetPuCode === pu);
}

/**
 * One sheet through the configured provider. A sheet whose first read isn't clean gets a second read by the
 * stronger model when one is set (Claude: Sonnet first, Opus on failures); the second read is the one kept,
 * and the same checks then decide between 'read' and the review queue.
 */
export async function readSheet(bytes: Buffer, contentType: string, parties: string[], pu: string,
                                provider: OcrProvider = ocrProvider()): Promise<{ parsed: ParsedSheet; provider: string }> {
  const once = async (p: OcrProvider) => p.extract ? p.extract(bytes, contentType, parties) : parseEc8a(await p.read!(bytes, contentType), parties);
  const first = await once(provider);
  if (!provider.reread || sheetIsClean(first, pu)) return { parsed: first, provider: provider.name };
  try {
    return { parsed: await once(provider.reread), provider: provider.reread.name };
  } catch (e) {
    log('ocr', `${pu}: second read failed, keeping the first: ${(e as Error).message}`);
    return { parsed: first, provider: provider.name };
  }
}

/** An IReV sheet's bytes: our copy if we kept one, otherwise streamed from INEC's link (read, then dropped) */
export async function irevSheetBytes(electionId: string, pu: string): Promise<{ bytes: Buffer; contentType: string; version: number }> {
  const av = await one(`select storage_path, sheet_url, seen_doc_ids from public.irev_availability where election_id = $1 and pu_code = $2`, [electionId, pu]);
  if (!av?.storage_path && !av?.sheet_url) throw new Error('No stored sheet or link');
  const version = Math.max(1, (av.seen_doc_ids ?? []).length);
  const { bytes, contentType } = av.storage_path ? await storage().get('irev', av.storage_path) : await sheetFromLink(av.sheet_url);
  return { bytes, contentType, version };
}

/**
 * Saves a reading of an IReV sheet: 'read' when it passes every check, otherwise 'needs_review' (Sheet review in the
 * room). keepConfirmed: a bulk read never replaces figures a person already confirmed for that sheet.
 */
export async function saveIrevReading(electionId: string, pu: string, version: number, parsed: ParsedSheet, provider: string,
                                      opts: { keepConfirmed?: boolean } = {}): Promise<string> {
  const issues = sheetIssues(parsed);
  const status = provider !== 'manual' && sheetIsClean(parsed, pu) ? 'read' : 'needs_review';
  const f = parsed.figures;
  const saved = await q(
    `insert into public.irev_sheet_results (election_id, pu_code, sheet_version, registered, accredited, rejected, total_valid, votes,
                                            confidence, min_confidence, sheet_pu_code, ocr_status, check_issues,
                                            ballots_received, unused, spoiled, used)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
     on conflict (election_id, pu_code, sheet_version) do update set registered = excluded.registered, accredited = excluded.accredited,
       rejected = excluded.rejected, total_valid = excluded.total_valid, votes = excluded.votes, confidence = excluded.confidence,
       min_confidence = excluded.min_confidence, sheet_pu_code = excluded.sheet_pu_code, ocr_status = excluded.ocr_status,
       check_issues = excluded.check_issues, ballots_received = excluded.ballots_received, unused = excluded.unused,
       spoiled = excluded.spoiled, used = excluded.used
       where not $18 or irev_sheet_results.ocr_status <> 'confirmed'
     returning 1`,
    [electionId, pu, version, f.registered, f.accredited, f.rejected, f.totalValid, json(f.votes), json(parsed.confidence),
     parsed.minConfidence, parsed.sheetPuCode, status, json(issues),
     parsed.ballots.ballots_received ?? null, parsed.ballots.unused ?? null, parsed.ballots.spoiled ?? null, parsed.ballots.used ?? null,
     !!opts.keepConfirmed]);
  await q(
    `insert into public.ocr_extractions (election_id, pu_code, source, sheet_version, sheet_pu_code, serial_no, figures, confidence, min_confidence, provider)
     values ($1, $2, 'irev', $3, $4, $5, $6, $7, $8, $9)`,
    [electionId, pu, version, parsed.sheetPuCode, parsed.serialNo, json(f), json(parsed.confidence), parsed.minConfidence, provider]);
  if (!saved.length) return 'confirmed';   // a person's figures stay
  await q(`update public.irev_availability set ocr_status = $3 where election_id = $1 and pu_code = $2 and ($4 = false or ocr_status <> 'confirmed')`,
    [electionId, pu, status, !!opts.keepConfirmed]);
  if (status === 'read') await q(`select public.svc_verify_unit($1, $2)`, [electionId, pu]);
  return status;
}

/** Read one IReV sheet now. Returns 'read' or 'needs_review'. */
export async function ocrIrevSheet(electionId: string, pu: string): Promise<string> {
  const { bytes, contentType, version } = await irevSheetBytes(electionId, pu);
  const { parsed, provider } = await readSheet(bytes, contentType, await partiesOf(electionId), pu);
  return saveIrevReading(electionId, pu, version, parsed, provider);
}

/** Read one agent's EC8A photo; the database then tells the agent what it says (svc_sheet_read_done). */
async function readAgentPhoto(submissionId: string): Promise<void> {
  const s = await one(`select id, tenant_id, election_id, pu_code, sheet_photo_path from public.result_submissions where id = $1`, [submissionId]);
  if (!s?.sheet_photo_path) return;
  const { bytes, contentType } = await storage().get('ec8a', s.sheet_photo_path);
  const { parsed, provider } = await readSheet(bytes, contentType, await partiesOf(s.election_id), s.pu_code);
  const x = await one<{ id: string }>(
    `insert into public.ocr_extractions (tenant_id, election_id, pu_code, source, submission_id, sheet_pu_code, serial_no, figures, confidence, min_confidence, provider)
     values ($1, $2, $3, 'agent_photo', $4, $5, $6, $7, $8, $9, $10) returning id`,
    [s.tenant_id, s.election_id, s.pu_code, s.id, parsed.sheetPuCode, parsed.serialNo, json(parsed.figures), json(parsed.confidence),
     parsed.minConfidence, provider]);
  await q(`select public.svc_sheet_read_done($1, $2, $3)`, [s.id, x!.id, parsed.missing.length === 0]);
}

/** A queued sheet: an agent's photo the moment it is saved, or an IReV sheet as it appears (sheet_reads). */
export interface SheetRead { id: string; kind: 'agent_photo' | 'irev'; submission_id: string | null; election_id: string; pu_code: string; attempts: number }
export const SHEET_READ_TRIES = 4;

/**
 * Reads the sheets waiting in the queue, a few at a time. A read that fails is tried again 3 minutes later; after
 * SHEET_READ_TRIES the agent is told the room will look at the photo (IReV: the agents are asked without figures).
 * With no reader set up (OCR_PROVIDER=manual) nothing is read: agents' photos go quietly to the room, and IReV's
 * agents are asked straight away.
 */
export async function processSheetReads(limit: number): Promise<number> {
  const rows = await q<SheetRead>(`select * from public.svc_claim_sheet_reads($1)`, [limit]);
  const manual = config.ocr.provider === 'manual';
  await Promise.all(rows.map(async (r) => {
    try {
      if (r.kind === 'agent_photo') {
        if (manual) await q(`update public.result_submissions set sheet_status = null where id = $1 and sheet_status = 'reading'`, [r.submission_id]);
        else await readAgentPhoto(r.submission_id!);
      } else {
        if (!manual) await ocrIrevSheet(r.election_id, r.pu_code);
        await q(`select public.svc_irev_read_done($1, $2)`, [r.election_id, r.pu_code]);
      }
      await q(`delete from public.sheet_reads where id = $1`, [r.id]);
    } catch (e) {
      const msg = (e as Error).message;
      log('ocr', `${r.kind} ${r.pu_code}: ${msg} (try ${r.attempts} of ${SHEET_READ_TRIES})`);
      if (r.attempts < SHEET_READ_TRIES) {
        await q(`update public.sheet_reads set last_error = $2 where id = $1`, [r.id, msg.slice(0, 500)]);
        return;
      }
      if (r.kind === 'agent_photo') await q(`select public.svc_sheet_read_gave_up($1)`, [r.submission_id]);
      else await q(`select public.svc_irev_read_done($1, $2)`, [r.election_id, r.pu_code]);
      await q(`delete from public.sheet_reads where id = $1`, [r.id]);
    }
  }));
  return rows.length;
}
