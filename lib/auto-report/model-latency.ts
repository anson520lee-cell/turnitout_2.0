export type PlaybackWork = "paid_report" | "report_rewrite";
export type LatencySample = { prompt_tokens: number; ms: number };

const TYPICAL_CALL = {
  paid_report: { tokens: 4_100, ms: 32_000 },
  report_rewrite: { tokens: 2_500, ms: 20_000 },
};

/** Approximate token counts for matching request sizes. The provider's tokenizer is not needed for playback. */
export function approximatePromptTokens(...messages: string[]) {
  let tokens = 8;
  for (const message of messages) {
    for (const char of message) tokens += char.charCodeAt(0) < 128 ? 0.25 : 0.75;
  }
  return Math.ceil(tokens);
}

function callEstimate(kind: PlaybackWork, tokens: number, percentile: number, history: readonly LatencySample[]) {
  const width = Math.max(650, tokens * 0.2);
  const nearby = history.filter(sample => Math.abs(sample.prompt_tokens - tokens) <= width);
  if (nearby.length < 8) {
    const typical = TYPICAL_CALL[kind];
    const ratio = Math.max(0.55, Math.min(2, tokens / typical.tokens));
    return typical.ms * (0.5 + 0.5 * ratio) * (percentile / 0.75);
  }

  const times = nearby.map(sample => sample.ms).sort((a, b) => a - b);
  return times[Math.floor(percentile * (times.length - 1))];
}

/** A wave runs in parallel. Its slowest call sets the pace; later waves add to the estimate. */
export function estimateModelWorkMs(
  kind: PlaybackWork,
  promptTokens: readonly number[],
  concurrency: number,
  history: readonly LatencySample[],
) {
  const width = Math.max(1, Math.floor(concurrency));
  let estimate = 0;
  for (let i = 0; i < promptTokens.length; i += width) {
    const wave = promptTokens.slice(i, i + width);
    // Aim for the upper range of the whole wave, with a cap for sparse or noisy tails.
    const percentile = Math.min(0.9, 0.75 ** (1 / wave.length));
    estimate += Math.max(...wave.map(tokens => callEstimate(kind, tokens, percentile, history))) + 2_500;
  }
  return Math.round(estimate);
}
