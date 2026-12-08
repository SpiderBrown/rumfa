// Reads one EC8A sheet (photo or PDF) with the configured OCR provider and prints what it found, the checks and
// whether it would be accepted or sent to review. No database. Use it for the accuracy test on real sheets.
// Usage: node dist/scripts/ocr-try <sheet.jpg|pdf> [--pu 32-06-01-001] [--parties A,AA,APC,...]
// Uses OCR_PROVIDER and its keys from .env (for Claude: OCR_PROVIDER=claude and ANTHROPIC_API_KEY). Each run is billed.
import { readFileSync } from 'node:fs';
import { readSheet, sheetIsClean, sheetIssues } from '../worker/ocr/pipeline';
import { arg } from './run';

const PARTIES_2023 = 'A,AA,AAC,ADC,ADP,APC,APGA,APM,APP,BP,LP,NNPP,NRM,PDP,PRP,SDP,YPP,ZLP';

void (async () => {
  const file = process.argv[2];
  if (!file || file.startsWith('--')) throw new Error('Usage: ocr-try <sheet.jpg|pdf> [--pu SS-LL-WW-PPP] [--parties A,APC,...]');
  const bytes = readFileSync(file);
  const contentType = /\.pdf$/i.test(file) ? 'application/pdf' : 'image/jpeg';
  const parties = (arg('--parties') ?? PARTIES_2023).split(',').map((p) => p.trim().toUpperCase()).filter(Boolean);
  const pu = arg('--pu') ?? '';
  const started = Date.now();
  const { parsed, provider } = await readSheet(bytes, contentType, parties, pu);
  console.log(JSON.stringify({
    provider, seconds: Math.round((Date.now() - started) / 100) / 10,
    ...parsed,
    issues: sheetIssues(parsed),
    verdict: sheetIsClean(parsed, pu || parsed.sheetPuCode || '') ? 'read' : 'needs_review',
  }, null, 2));
})().catch((e) => { console.error((e as Error).message); process.exitCode = 1; });
