// Reads an EC8A sheet with Claude (vision): the model looks at the whole table, the way a person does, and
// returns the figures in a fixed JSON shape. It only reads; it never corrects. The arithmetic checks, the
// confidence threshold and the review queue stay in our code (pipeline.ts), so a wrong read can't slip through
// just because the model was sure of itself.

import Anthropic from '@anthropic-ai/sdk';
import { workerConfig as config } from '../config';
import type { ResultFigures } from '../../shared';
import { type BallotPapers, type ParsedSheet, wordsToNumber } from './ec8a-parser';

/** What the model returns (the JSON schema below, as a type). null = left blank or can't be read. */
export interface ClaudeSheet {
  pu_code: string | null;
  serial_no: string | null;
  summary: {
    registered: number | null; accredited: number | null; ballots_received: number | null; unused: number | null;
    spoiled: number | null; rejected: number | null; total_valid: number | null; used: number | null;
  };
  total_valid_words: string | null;
  parties: { party: string; figure: number | null; words: string | null; blank: boolean }[];
  doubtful: { field: string; reason: string }[];
}

const SUMMARY = ['registered', 'accredited', 'ballots_received', 'unused', 'spoiled', 'rejected', 'total_valid', 'used'] as const;
const intOrNull = { anyOf: [{ type: 'integer' }, { type: 'null' }] };
const strOrNull = { anyOf: [{ type: 'string' }, { type: 'null' }] };

/** The answer's shape. Party names come from the election's ballot, so the model can only use those. */
export function sheetSchema(parties: string[]): Record<string, unknown> {
  return {
    type: 'object', additionalProperties: false,
    required: ['pu_code', 'serial_no', 'summary', 'total_valid_words', 'parties', 'doubtful'],
    properties: {
      pu_code: strOrNull,
      serial_no: strOrNull,
      summary: {
        type: 'object', additionalProperties: false, required: [...SUMMARY],
        properties: Object.fromEntries(SUMMARY.map((k) => [k, intOrNull])),
      },
      total_valid_words: strOrNull,
      parties: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false, required: ['party', 'figure', 'words', 'blank'],
          properties: { party: { type: 'string', enum: parties }, figure: intOrNull, words: strOrNull, blank: { type: 'boolean' } },
        },
      },
      doubtful: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false, required: ['field', 'reason'],
          properties: { field: { type: 'string' }, reason: { type: 'string' } },
        },
      },
    },
  };
}

const SYSTEM = `You read INEC Form EC8A (Statement of Result of Poll from Polling Unit) from a photo or scan, for an election situation room. You transcribe; you never correct.

The sheet has:
- A header: State, LGA, Registration Area (ward) and Polling Unit, each with code boxes, and a serial number (S/N) such as PE/0001071.
- Summary items 1-8: 1 voters on the register, 2 accredited voters, 3 ballot papers issued to the polling unit, 4 unused ballot papers, 5 spoiled ballot papers, 6 rejected ballots, 7 total valid votes, 8 total used ballot papers.
- A table: one row per party, with votes IN FIGURES and IN WORDS, then the polling agent's name/signature. At the bottom, TOTAL VALID VOTES in figures and words.

How to read it:
- pu_code: the four code boxes as SS-LL-WW-PPP (2, 2, 2 and 3 digits, zero-padded), e.g. 32-06-01-001. null if any box can't be read.
- summary: map items 1-8 to registered, accredited, ballots_received, unused, spoiled, rejected, total_valid, used. Write each number exactly as written, even when the items don't add up. A dash, "nil" or a slashed zero is 0. null if the box is empty or can't be read.
- parties: one entry for every party row printed on the sheet, using the party acronym. figure is the IN FIGURES column; words is the IN WORDS column copied as written (null if empty). If both columns hold only a dash, a line, "nil" or nothing, set blank true and figure null.
- Handwriting often sits on or across the line between two rows. Decide the row from where the writing lines up across the whole sheet (if every entry sits a little below its row, this one does too), and from the words column. If it's still unclear, choose the likelier row and add an entry to doubtful.
- total_valid_words: the words at TOTAL VALID VOTES.
- doubtful: every field you are not sure of, as "registered", "accredited", "ballots_received", "unused", "spoiled", "rejected", "totalValid", "used", "pu_code", "serial_no" or "votes.<PARTY>", with a short reason (smudged, overwritten, between rows, figures and words differ...). Leave it empty when you are sure of everything.
- Never change a number to make the totals add up. Never guess a number you can't see: use null and list it in doubtful.
- If the image is not an EC8A result sheet, return every value null, parties empty, and doubtful [{"field":"sheet","reason":"not an EC8A"}].`;

/** Our confidence per field from what the model saw: figures that agree with the words count most. */
export function toParsedSheet(raw: ClaudeSheet, parties: string[]): ParsedSheet {
  const doubt = new Set(raw.doubtful.map((d) => d.field.trim()));
  const confidence: Record<string, number> = {};
  const missing: string[] = [];
  const s = raw.summary;
  const header = (key: keyof Omit<ResultFigures, 'votes'>, v: number | null): number => {
    if (v === null) { missing.push(key); confidence[key] = 0; return 0; }
    confidence[key] = doubt.has(key) ? 0.5 : 0.95;
    return v;
  };
  const figures: ResultFigures = {
    registered: header('registered', s.registered),
    accredited: header('accredited', s.accredited),
    rejected: header('rejected', s.rejected),
    totalValid: header('totalValid', s.total_valid),
    votes: {},
  };
  if (s.total_valid !== null && raw.total_valid_words) {
    const w = wordsToNumber(raw.total_valid_words);
    if (w !== null) confidence.totalValid = Math.min(confidence.totalValid, w === s.total_valid ? 0.98 : 0.4);
  }

  // Items 3, 4, 5 and 8: kept when read, never required
  const ballots: BallotPapers = {};
  for (const k of ['ballots_received', 'unused', 'spoiled', 'used'] as const) {
    if (s[k] !== null) { ballots[k] = s[k]!; confidence[k] = doubt.has(k) ? 0.5 : 0.95; }
  }

  const rows = new Map(raw.parties.map((p) => [p.party.toUpperCase(), p]));
  for (const party of parties) {
    const key = `votes.${party}`;
    const row = rows.get(party.toUpperCase());
    if (!row || (!row.blank && row.figure === null)) { missing.push(key); continue; }
    if (row.blank) { figures.votes[party] = 0; confidence[key] = doubt.has(key) ? 0.5 : 0.95; continue; }
    figures.votes[party] = row.figure!;
    const words = row.words ? wordsToNumber(row.words) : null;
    // Figures and words agree -> strong; disagree -> weak; no words -> fair
    let c = words === null ? 0.9 : words === row.figure ? 0.97 : 0.4;
    if (doubt.has(key)) c = Math.min(c, 0.5);
    confidence[key] = c;
  }

  const pu = raw.pu_code && /^\d{2}-\d{2}-\d{2}-\d{3}$/.test(raw.pu_code) && !doubt.has('pu_code') ? raw.pu_code : null;
  const values = Object.values(confidence);
  return {
    figures, ballots, confidence, missing,
    minConfidence: missing.length || doubt.has('sheet') || !values.length ? 0 : Math.min(...values),
    sheetPuCode: pu,
    serialNo: raw.serial_no,
  };
}

/** What the API accepts as an image, from the bytes themselves (stored content types aren't always right). */
function mediaOf(bytes: Buffer, contentType: string): 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' | 'application/pdf' {
  const head = bytes.subarray(0, 12);
  if (head.subarray(0, 4).toString() === '%PDF' || contentType.includes('pdf')) return 'application/pdf';
  if (head[0] === 0x89 && head.subarray(1, 4).toString() === 'PNG') return 'image/png';
  if (head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (head.subarray(0, 3).toString() === 'GIF') return 'image/gif';
  return 'image/jpeg';
}

let client: Anthropic | null = null;
export const anthropic = (): Anthropic => (client ??= new Anthropic({ apiKey: config.ocr.anthropicApiKey || undefined, timeout: 180_000, maxRetries: 3 }));

/** The request that reads one sheet: sent at once (readWithClaude) or as one line of a batch (batch.ts) */
export function sheetParams(bytes: Buffer, contentType: string, parties: string[], model: string,
                            effort: 'low' | 'medium' | 'high'): Anthropic.MessageCreateParamsNonStreaming {
  const media = mediaOf(bytes, contentType);
  const data = bytes.toString('base64');
  const sheet: Anthropic.ContentBlockParam = media === 'application/pdf'
    ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }
    : { type: 'image', source: { type: 'base64', media_type: media, data } };
  return {
    model,
    max_tokens: 16000,
    system: SYSTEM,
    output_config: { effort, format: { type: 'json_schema', schema: sheetSchema(parties) } },
    messages: [{
      role: 'user',
      content: [sheet, { type: 'text', text: `Party rows on this ballot: ${parties.join(', ')}. Read the sheet.` }],
    }],
  };
}

/** The model's answer as figures. Throws if it refused or ran out of room (the read is tried again or fails). */
export function parseSheetMessage(res: Anthropic.Message, parties: string[]): ParsedSheet {
  if (res.stop_reason === 'refusal') throw new Error(`${res.model} declined to read the sheet`);
  if (res.stop_reason === 'max_tokens') throw new Error(`${res.model} ran out of output tokens`);
  const text = res.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text;
  if (!text) throw new Error(`${res.model} returned no answer`);
  return toParsedSheet(JSON.parse(text) as ClaudeSheet, parties);
}

/** One read of a sheet by one model, straight away. */
export async function readWithClaude(
  bytes: Buffer, contentType: string, parties: string[], model: string, effort: 'low' | 'medium' | 'high',
): Promise<ParsedSheet> {
  return parseSheetMessage(await anthropic().messages.create(sheetParams(bytes, contentType, parties, model, effort)), parties);
}
