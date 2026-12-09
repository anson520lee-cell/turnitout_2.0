import "server-only";

import { isSupabaseConfigured } from "@/lib/env";
import { DRAFT_GUARD } from "@/lib/local-model/prompts";
import { getModelSetting, getScanReportPrompt } from "@/lib/site-settings";
import { createAdminClient } from "@/lib/supabase/admin";
import { approximatePromptTokens, estimateModelWorkMs, type LatencySample, type PlaybackWork } from "./model-latency";
import { REVIEW_CONCURRENCY } from "./review-limits";
import { REVIEW_CONTEXT_CHARS } from "./review-model";
import { prepareReview, reviewInput, reviewSystem } from "./review";
import { CITATION_RULE, REWRITE_PROMPT, REWRITE_STREAM_BATCH, pickFlagged, rewriteInput } from "./rewrite";
import type { AutoReportResult } from "./stitch";

const LOOKBACK_MS = 7 * 24 * 60 * 60_000;
const HISTORY_TTL_MS = 10 * 60_000;
const HISTORY_RETRY_MS = 30_000;
const historyCache = new Map<string, { expiresAt: number; samples: LatencySample[] }>();

/** Keep only anonymous timings in this cache, and allow playback to start if they cannot be read quickly. */
async function recentLatencies(kind: PlaybackWork, model: string, effort: string, signal: AbortSignal) {
  const key = JSON.stringify([kind, model, effort]);
  const cached = historyCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.samples;
  if (!isSupabaseConfigured) return [];
  let samples = cached?.samples ?? [];
  let ttl = HISTORY_RETRY_MS;
  try {
    const { data, error } = await createAdminClient()
      .from("model_usage")
      .select("prompt_tokens,ms")
      .eq("purpose", kind)
      .eq("model", model)
      .eq("effort", effort)
      .eq("ok", true)
      .is("reason", null)
      .gt("ms", 0)
      .gt("prompt_tokens", 0)
      .gte("created_at", new Date(Date.now() - LOOKBACK_MS).toISOString())
      .order("created_at", { ascending: false })
      .limit(240)
      .abortSignal(signal)
      .returns<LatencySample[]>();
    if (!error && data) {
      samples = data;
      ttl = HISTORY_TTL_MS;
    }
  } catch {
    // The forecast can use the last available sample or its calibrated defaults.
  }
  historyCache.set(key, { expiresAt: Date.now() + ttl, samples });
  return samples;
}

export async function estimateReportPlayback(text: string) {
  const pieces = prepareReview(text, undefined, REVIEW_CONTEXT_CHARS).pieces;
  if (!pieces.length) return 0;
  const signal = AbortSignal.timeout(1_200);
  const [setting, prompt] = await Promise.all([getModelSetting(signal), getScanReportPrompt(signal)]);
  const system = reviewSystem(prompt, true);
  const tokens = pieces.map(piece => approximatePromptTokens(system, reviewInput(piece)));
  const history = await recentLatencies("paid_report", setting.model, setting.effort, signal);
  const configuredBatch = Number(process.env.AUTO_REPORT_PIECES_PER_REQUEST);
  const concurrency = Number.isSafeInteger(configuredBatch) && configuredBatch > 0
    ? Math.min(REVIEW_CONCURRENCY, configuredBatch)
    : REVIEW_CONCURRENCY;
  return estimateModelWorkMs("paid_report", tokens, concurrency, history);
}

export async function estimateRefinementPlayback(report: AutoReportResult) {
  const flagged = pickFlagged(report);
  if (!flagged.length) return 0;
  const system = [REWRITE_PROMPT, CITATION_RULE, DRAFT_GUARD].join("\n\n");
  const tokens: number[] = [];
  for (let i = 0; i < flagged.length; i += REWRITE_STREAM_BATCH) {
    const batch = flagged.slice(i, i + REWRITE_STREAM_BATCH);
    tokens.push(approximatePromptTokens(system, rewriteInput(batch, report)));
  }
  const signal = AbortSignal.timeout(1_200);
  const { model } = await getModelSetting(signal);
  const history = await recentLatencies("report_rewrite", model, "low", signal);
  return estimateModelWorkMs("report_rewrite", tokens, tokens.length, history);
}
