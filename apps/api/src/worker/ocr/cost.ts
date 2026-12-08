// What reading sheets with Claude costs, before (an estimate shown in Rumfa Console before anything is spent) and
// after (from the tokens Anthropic reports). Prices are per million tokens, in US dollars; the Batch API is half price.

export type OcrModel = 'claude-haiku-5-5' | 'claude-sonnet-5-5' | 'claude-opus-5-5' | 'claude-fable-5-2';
export type Effort = 'low' | 'medium' | 'high';

export const OCR_MODELS: Record<OcrModel, { label: string; input: number; output: number }> = {
  'claude-haiku-5-5': { label: 'Haiku 5.5 (cheapest; untested on EC8A)', input: 0.10, output: 0.50 },
  'claude-sonnet-5-5': { label: 'Sonnet 5.5 (recommended)', input: 2, output: 10 },
  'claude-opus-5-5': { label: 'Opus 5.5 (stronger)', input: 4, output: 20 },
  'claude-fable-5-2': { label: 'Fable 5.2 (most capable)', input: 8, output: 40 },
};
export const isOcrModel = (m: string): m is OcrModel => m in OCR_MODELS;

/** Naira to the dollar for estimates (NGN_PER_USD); change it with the day's rate */
export const ngnPerUsd = (): number => Number(process.env.NGN_PER_USD) || 1600;

// Tokens one sheet takes. Input: the photo (~2,500 at 2000 px) plus the instructions and answer shape (~1,300).
// Output: the JSON answer (~700) plus the model's thinking, which grows with effort.
const INPUT_TOKENS = 3_800;
const OUTPUT_TOKENS: Record<Effort, [number, number]> = { low: [1_000, 2_000], medium: [1_500, 3_500], high: [3_000, 7_000] };

export interface CostEstimate {
  model: OcrModel; effort: Effort; batch: boolean; sheets: number; ngnPerUsd: number;
  perSheetNgn: [number, number]; totalNgn: [number, number]; totalUsd: [number, number];
}

export function estimateCost(sheets: number, model: OcrModel, effort: Effort, batch: boolean): CostEstimate {
  const p = OCR_MODELS[model];
  const discount = batch ? 0.5 : 1;
  const usd = (out: number) => ((INPUT_TOKENS * p.input + out * p.output) / 1e6) * discount;
  const [lo, hi] = OUTPUT_TOKENS[effort].map(usd) as [number, number];
  const rate = ngnPerUsd();
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    model, effort, batch, sheets, ngnPerUsd: rate,
    perSheetNgn: [round(lo * rate), round(hi * rate)],
    totalNgn: [Math.round(lo * rate * sheets), Math.round(hi * rate * sheets)],
    totalUsd: [round(lo * sheets), round(hi * sheets)],
  };
}

/** What was actually spent, from the usage Anthropic reports (thinking is billed as output) */
export function actualCostUsd(model: string, usage: { input_tokens?: number; output_tokens?: number }, batch: boolean): number {
  const p = isOcrModel(model) ? OCR_MODELS[model] : OCR_MODELS['claude-opus-5-5'];
  return (((usage.input_tokens ?? 0) * p.input + (usage.output_tokens ?? 0) * p.output) / 1e6) * (batch ? 0.5 : 1);
}
