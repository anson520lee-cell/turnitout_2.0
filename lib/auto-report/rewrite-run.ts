import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { WritingModelRunError, writingModelEnabled, runWritingModel } from "@/lib/writing-model";
import { DRAFT_GUARD } from "@/lib/local-model/prompts";
import { logModelCall, rewriteLimitReached } from "@/lib/model-usage";
import { getModelSetting } from "@/lib/site-settings";
import { audit } from "@/lib/audit";
import type { AutoReportResult, ReportSentence } from "./stitch";
import {
  CITATION_RULE,
  REWRITE_BATCH,
  REWRITE_PROMPT,
  buildItems,
  currentResult,
  knownNames,
  mergeRound,
  needsRound,
  parseRewrites,
  pickFlagged,
  rewriteCredits,
  rewriteInput,
  roundTargets,
  type ReportRewrite,
  type RewriteItem,
} from "./rewrite";

/**
 * Makes the suggested rewrites for a finished report, once: the Writing Refinement add-on, paid in credits (price in
 * config/pricing.ts rewritePricing) only when suggestions were made. The report itself, its score and its band are
 * never touched, and the new text is not scored here: rewrite-check.ts re-checks the text with every suggestion in
 * place once the suggestions are saved. While that score is still above the target, makeRound rewrites the sentences
 * it still counts again (no extra charge), and the re-check decides whether that round is kept.
 */

const LEASE_MS = 150_000;
/** Two attempts (thinking, then not) must fit inside the route's 120 s. */
const CALL_TIMEOUT_MS = 50_000;
/** The retry of refused suggestions only starts while there is still time for it inside the route's 120 s. */
const RETRY_BEFORE_MS = 60_000;

export type RewriteOutcome =
  | { ok: true; rewrite: ReportRewrite }
  | { ok: false; reason: "no_report" | "nothing_flagged" | "busy" | "daily_limit" | "unavailable" | "no_suggestions" }
  | { ok: false; reason: "insufficient"; credits: number; balance: number };

async function askBatch(batch: ReportSentence[], result: AutoReportResult, model: string, redo?: Map<number, string>, round = 1): Promise<Map<number, string> | null> {
  try {
    const res = await runWritingModel({
      system: [REWRITE_PROMPT, CITATION_RULE, DRAFT_GUARD].join("\n\n"),
      user: rewriteInput(batch, result, redo, round),
      maxTokens: 12_000,
      model,
      effort: "low",
      timeoutMs: CALL_TIMEOUT_MS,
    });
    await logModelCall("report_rewrite", { ok: true, result: res });
    if (res.truncated) return null;
    return parseRewrites(res.text);
  } catch (e) {
    if (e instanceof WritingModelRunError) await logModelCall("report_rewrite", { ok: false, error: e });
    return null;
  }
}

/** The saved rewrite of a report, if there is one. */
export async function savedRewrite(orderId: string): Promise<ReportRewrite | null> {
  const { data } = await createAdminClient().from("auto_reports").select("rewrite").eq("order_id", orderId).maybeSingle<{ rewrite: ReportRewrite | null }>();
  return data?.rewrite ?? null;
}

/** Generate candidate suggestions privately for settlement or the internal backtest. */
export async function generateRewrite(result: AutoReportResult, flagged: ReportSentence[]): Promise<ReportRewrite | null> {
  const started = Date.now();
  const { model } = await getModelSetting();
  const known = knownNames(result);
  const batches: ReportSentence[][] = [];
  for (let i = 0; i < flagged.length; i += REWRITE_BATCH) batches.push(flagged.slice(i, i + REWRITE_BATCH));
  const first = await Promise.all(batches.map((batch) => askBatch(batch, result, model)));
  if (first.every((a) => a === null)) return null;
  const answers = new Map<number, string>();
  for (const a of first) for (const [n, t] of a ?? []) answers.set(n, t);

  let items: RewriteItem[] = buildItems(flagged, answers, known);
  // One more try for the sentences whose suggestion was refused, telling the model why.
  const redo = new Map(items.filter((i) => i.rewrite === null && i.kept).map((i) => [i.n, i.kept as string]));
  if (redo.size && Date.now() - started < RETRY_BEFORE_MS) {
    const again = await askBatch(flagged.filter((s) => redo.has(s.n)), result, model, redo);
    if (again) {
      for (const [n, t] of again) answers.set(n, t);
      items = buildItems(flagged, answers, known);
    }
  }
  return { version: 1, model, createdAt: new Date().toISOString(), items };
}

export async function makeRewrite(orderId: string, who: { userId: string; admin: boolean }): Promise<RewriteOutcome> {
  const db = createAdminClient();
  const { data: report } = await db.from("auto_reports").select("status,result,rewrite").eq("order_id", orderId).maybeSingle<{ status: string; result: AutoReportResult | null; rewrite: ReportRewrite | null }>();
  if (!report || report.status !== "done" || !report.result) return { ok: false, reason: "no_report" };
  if (report.rewrite) return { ok: true, rewrite: report.rewrite };
  const flagged = pickFlagged(report.result);
  if (!flagged.length) return { ok: false, reason: "nothing_flagged" };
  if (!writingModelEnabled()) return { ok: false, reason: "unavailable" };
  if (await rewriteLimitReached()) return { ok: false, reason: "daily_limit" };

  // What it costs, and whether the account can pay, before any model call. An admin's own test is free.
  const { data: order } = await db.from("orders").select("price,source_text,daily_free_chars").eq("id", orderId).maybeSingle<{ price: number; source_text: string | null; daily_free_chars: number }>();
  if (!order) return { ok: false, reason: "no_report" };
  const credits = who.admin ? 0 : rewriteCredits(order, report.result);
  const attempt = crypto.randomUUID();
  const args = { p_order: orderId, p_attempt: attempt };
  const { data: reservation, error } = await db.rpc("begin_report_rewrite", { ...args, p_actor: who.userId, p_credits: credits });
  if (error || !reservation) return { ok: false, reason: "unavailable" };
  if (reservation.state === "saved") return { ok: true, rewrite: reservation.rewrite };
  if (reservation.state === "insufficient") return { ok: false, reason: "insufficient", credits, balance: reservation.balance };
  if (reservation.state !== "reserved") return { ok: false, reason: reservation.state === "busy" ? "busy" : "no_report" };
  try {
    const rewrite = await generateRewrite(report.result, flagged);
    if (!rewrite || !rewrite.items.some((item) => item.rewrite)) return { ok: false, reason: rewrite ? "no_suggestions" : "unavailable" };
    const { data: saved, error: saveError } = await db.rpc("finish_report_rewrite", { ...args, p_rewrite: rewrite, p_actor: who.userId });
    if (saveError) {
      const committed = await savedRewrite(orderId);
      if (committed) return { ok: true, rewrite: committed };
    }
    return saved ? { ok: true, rewrite: saved as ReportRewrite } : { ok: false, reason: "unavailable" };
  } finally {
    // Safe after commit or a lost response. An expired reservation is also recovered by the runner.
    await db.rpc("release_report_rewrite", args);
  }
}

export type RoundOutcome = { ok: true; rewrite: ReportRewrite } | { ok: false; reason: "no_rewrite" | "busy" | "daily_limit" | "unavailable" };

/**
 * One more round of rewriting, after a re-check that still scores above the target: the sentences it still counts
 * are rewritten again (told that they are rewrites still flagged), checked, and saved as `pending` for the re-check to
 * keep or drop. When nothing is left to do (target reached, rounds used up, a round already waiting) the rewrite comes
 * back unchanged. Included in the add-on's price.
 */
export async function makeRound(orderId: string): Promise<RoundOutcome> {
  const db = createAdminClient();
  const { data: report } = await db.from("auto_reports").select("result,rewrite").eq("order_id", orderId).maybeSingle<{ result: AutoReportResult | null; rewrite: ReportRewrite | null }>();
  const rewrite = report?.rewrite;
  if (!report?.result || !rewrite) return { ok: false, reason: "no_rewrite" };
  if (!needsRound(rewrite)) return { ok: true, rewrite };
  if (!writingModelEnabled()) return { ok: false, reason: "unavailable" };
  if (await rewriteLimitReached()) return { ok: false, reason: "daily_limit" };

  const now = new Date();
  const { data: leased } = await db
    .from("auto_reports")
    .update({ rewrite_lease: new Date(now.getTime() + LEASE_MS).toISOString() })
    .eq("order_id", orderId)
    .or(`rewrite_lease.is.null,rewrite_lease.lt.${now.toISOString()}`)
    .select("order_id");
  if (!leased?.length) return { ok: false, reason: "busy" };

  const started = Date.now();
  const round = (rewrite.round ?? 1) + 1;
  try {
    const { model } = await getModelSetting();
    const targets = roundTargets(report.result, rewrite);
    const context = currentResult(report.result, rewrite.items);
    const known = knownNames(report.result);
    const batches: ReportSentence[][] = [];
    for (let i = 0; i < targets.length; i += REWRITE_BATCH) batches.push(targets.slice(i, i + REWRITE_BATCH));
    const answers = new Map<number, string>();
    for (const a of await Promise.all(batches.map((b) => askBatch(b, context, model, undefined, round)))) for (const [n, t] of a ?? []) answers.set(n, t);
    const students = new Map(report.result.paragraphs.flatMap((p) => p.sentences).map((s) => [s.n, s.text]));
    let fresh = buildItems(targets, answers, known, students);
    const redo = new Map(fresh.filter((i) => i.rewrite === null && i.kept && answers.has(i.n)).map((i) => [i.n, i.kept as string]));
    if (redo.size && Date.now() - started < RETRY_BEFORE_MS) {
      const again = await askBatch(targets.filter((s) => redo.has(s.n)), context, model, redo, round);
      for (const [n, t] of again ?? []) answers.set(n, t);
      fresh = buildItems(targets, answers, known, students);
    }
    // Nothing new to try: the round is used up and the rewrite stays as it was.
    const next: ReportRewrite = fresh.some((i) => i.rewrite) ? { ...rewrite, pending: { round, items: mergeRound(rewrite.items, fresh, report.result) } } : { ...rewrite, round };
    await db.from("auto_reports").update({ rewrite: next, rewrite_lease: null }).eq("order_id", orderId);
    await audit("report_rewrite_round", { orderId, detail: { round, targets: targets.length, suggested: fresh.filter((i) => i.rewrite).length } });
    return { ok: true, rewrite: next };
  } catch (e) {
    await db.from("auto_reports").update({ rewrite_lease: null }).eq("order_id", orderId);
    console.error("report rewrite round failed", e instanceof Error ? e.name : "error");
    return { ok: false, reason: "unavailable" };
  }
}
