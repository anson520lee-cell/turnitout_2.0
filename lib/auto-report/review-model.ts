import "server-only";

import { logModelCall, paidPieceLimitReached } from "@/lib/model-usage";
import { runWritingModel, WritingModelRunError, type ReasoningEffort } from "@/lib/writing-model";
import { finishReview, legacyReviewRubric, needsWholeDraftReview, parseReviewPiece, reviewInput, reviewSystem, type PreparedReview, type ReviewPiece } from "./review";
import { reportScore, type AutoReportResult, type PieceRead } from "./stitch";
import { REVIEW_TIMEOUT_MS, SOL_REVIEW_TIMEOUT_MS } from "./review-limits";

export const REVIEW_CONTEXT_CHARS = 900;

type ReviewSettings = { model: string; effort: ReasoningEffort; allowNoReasoningFallback?: boolean };

const SOL_REVIEW: ReviewSettings = { model: "gpt-6.2-sol", effort: "low", allowNoReasoningFallback: false };
const SOL_REVIEW_INSTRUCTIONS = [
  "INDEPENDENT SECOND REVIEW. Read the whole draft for independent, repeated rhetorical constructions across distinct paragraphs. Inspect repeated opposition and pivot clauses, compact reversal and takeaway sequences, and parallel callbacks. Cite an exact short evidence quote wholly within the target sentence. Explain what recurs across paragraphs; do not assign a pattern from genre, details, topic, fluency, or a single ordinary transition.",
  "Signal 8 is corroborative. Predictability alone does not establish a structural signal or justify High. Use High for actual sentences with multiple distinct evidence types. Apply the strongest human explanation before retaining a rating. Return only the mandatory sentences array and omit optional paragraphs and grammar.",
].join("\n\n");

function hasSolReview(settings: ReviewSettings): boolean {
  return process.env.AUTO_REPORT_SOL_REVIEW === "true" && settings.model === "gpt-6-luna" && settings.effort === "low";
}

/** Version the final result separately so a rollout can reuse primary pieces that are already in flight. */
export function finalReviewBasis(primaryBasis: string, settings: ReviewSettings): string {
  return hasSolReview(settings) ? `${primaryBasis}:sol-low-v1` : primaryBasis;
}

export function shouldReviewWithSolLow(report: AutoReportResult, settings: ReviewSettings): boolean {
  return hasSolReview(settings) && needsWholeDraftReview(report);
}

export function finishProductionReview(review: PreparedReview, reads: ReadonlyMap<number, PieceRead>) {
  return finishReview(review, reads, "supporting");
}

export async function requestReviewPiece(
  piece: ReviewPiece,
  system: string,
  settings: ReviewSettings,
  timeoutMs = REVIEW_TIMEOUT_MS,
) {
  const result = await runWritingModel({
    system, user: reviewInput(piece), ...settings,
    maxTokens: 24_000, timeoutMs, totalTimeoutMs: timeoutMs,
  });
  return { result, read: result.truncated ? null : parseReviewPiece(piece, result.text) };
}

/** An eligible draft receives one independent review, with the initial report available on provider failure. */
export async function reviewWithSolLow(
  primary: AutoReportResult, review: PreparedReview, prompt: string, deadline: number,
): Promise<AutoReportResult | null> {
  if (await paidPieceLimitReached()) return null;
  const timeoutMs = Math.min(SOL_REVIEW_TIMEOUT_MS, deadline - Date.now());
  if (timeoutMs <= 0) return null;

  const piece: ReviewPiece = { text: review.text, first: 0, count: review.sentences.length, sentences: review.sentences };
  const system = reviewSystem(`${legacyReviewRubric(prompt)}\n\n${SOL_REVIEW_INSTRUCTIONS}`, true);
  try {
    const { result, read } = await requestReviewPiece(piece, system, SOL_REVIEW, timeoutMs);
    await logModelCall("paid_report", { ok: true, result });
    if (!read) return null;
    const confirmed = finishProductionReview({ ...review, pieces: [piece] }, new Map([[0, read]]));
    if (!confirmed) return null;
    if (reportScore(confirmed.summary) <= reportScore(primary.summary)) return primary;
    return { ...confirmed, pieces: primary.pieces, grammar: primary.grammar };
  } catch (error) {
    if (error instanceof WritingModelRunError) await logModelCall("paid_report", { ok: false, error });
    else console.error("Sol review failed", error instanceof Error ? error.name : "error");
    return null;
  }
}
