const PLANNED_PROGRESS = 0.86;
const PENDING_LIMIT = 0.94;

/** Times are in wall-clock milliseconds relative to the beginning of the main animation. */
export function adaptivePlayback(elapsedMs: number, estimateMs: number, readyAtMs: number | null) {
  const budget = Math.max(1_000, estimateMs);
  const pending = (at: number) => {
    if (at <= budget) return PLANNED_PROGRESS * (Math.max(0, at) / budget);
    const overrun = at - budget;
    return PLANNED_PROGRESS + (PENDING_LIMIT - PLANNED_PROGRESS) * (overrun / (overrun + budget / 2));
  };

  if (readyAtMs === null || elapsedMs < readyAtMs) {
    return { fraction: pending(elapsedMs), finishAtMs: null };
  }

  const atResult = pending(readyAtMs);
  const tailMs = Math.max(1_800, Math.min(6_000, budget * (1 - atResult) / 2));
  const finishAtMs = readyAtMs + tailMs;
  return {
    fraction: elapsedMs >= finishAtMs ? 1 : atResult + (1 - atResult) * ((elapsedMs - readyAtMs) / tailMs),
    finishAtMs,
  };
}
