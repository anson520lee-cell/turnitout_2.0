import { NextResponse, type NextRequest } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { retention, uploads } from "@/config/app";
import { audit } from "@/lib/audit";

// Bound PostgREST filter lengths and the number of Worker subrequests.
const batchSize = 150;

function* batches<T>(rows: T[]) {
  for (let i = 0; i < rows.length; i += batchSize) yield rows.slice(i, i + batchSize);
}

async function removeSourceFiles(db: ReturnType<typeof createAdminClient>, ids: string[]) {
  const { data: files, error } = await db.from("order_files").select("storage_path").in("order_id", ids);
  if (error) throw new Error("Retention could not find source files");
  if (!files?.length) return;
  const result = await db.storage.from(uploads.documentsBucket).remove(files.map((file) => file.storage_path));
  if (result.error) throw new Error("Retention could not remove source files");
}

/**
 * Daily retention job. Cancels abandoned unpaid orders, clears eligible
 * source text and documents after orders close, and expires old reports.
 * Protected by CRON_SECRET.
 */
export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== "Bearer " + secret) {
    return new NextResponse("Unauthorized", { status: 401 });
  }
  const db = createAdminClient();
  const day = 86_400_000;
  const now = new Date();
  const today = now.toISOString();
  const sourceCutoff = new Date(now.getTime() - retention.sourceDocumentDays * day).toISOString();
  const reportCutoff = new Date(now.getTime() - retention.reportDays * day).toISOString();
  const unpaidCutoff = new Date(now.getTime() - retention.unpaidOrderDays * day).toISOString();

  // These orders can contain source text, even without a completed payment.
  const { data: stale, error: staleError } = await db
    .from("orders")
    .select("id")
    .eq("status", "awaiting_payment")
    .lt("created_at", unpaidCutoff)
    .limit(500);
  if (staleError) throw new Error("Retention could not find abandoned orders");

  let unpaid = 0;
  for (const group of batches(stale ?? [])) {
    const { data: claimed, error: claimError } = await db
      .from("payment_claims")
      .select("order_id")
      .eq("status", "pending")
      .in("order_id", group.map((order) => order.id));
    if (claimError) throw new Error("Retention could not check pending payment claims");
    const waiting = new Set((claimed ?? []).map((claim) => claim.order_id));
    const ids = group.filter((order) => !waiting.has(order.id)).map((order) => order.id);
    if (!ids.length) continue;

    await removeSourceFiles(db, ids);
    const { count, error } = await db
      .from("orders")
      .update({ status: "cancelled", cancelled_at: today, source_deleted_at: today, source_text: null }, { count: "exact" })
      .in("id", ids)
      .eq("status", "awaiting_payment");
    if (error) throw new Error("Retention could not cancel abandoned orders");
    unpaid += count ?? 0;
  }

  const { data: closed, error: closedError } = await db
    .from("orders")
    .select("id")
    .is("source_deleted_at", null)
    .in("status", ["completed", "cancelled"])
    .or("completed_at.lt." + sourceCutoff + ",cancelled_at.lt." + sourceCutoff)
    .limit(500);
  if (closedError) throw new Error("Retention could not find expired sources");

  let sources = 0;
  for (const group of batches(closed ?? [])) {
    const ids = group.map((order) => order.id);
    await removeSourceFiles(db, ids);
    // Mark the source as deleted once the uploads and model drafts are gone.
    const { error: draftError } = await db.from("model_jobs").delete().in("order_id", ids);
    if (draftError) throw new Error("Retention could not remove source drafts");
    const { count, error } = await db
      .from("orders")
      .update({ source_deleted_at: today, source_text: null }, { count: "exact" })
      .in("id", ids)
      .is("source_deleted_at", null);
    if (error) throw new Error("Retention could not clear expired source text");
    sources += count ?? 0;
  }

  const { data: oldReports, error: oldReportsError } = await db
    .from("screening_results")
    .select("id,report_storage_path,orders!inner(completed_at)")
    .not("report_storage_path", "is", null)
    .lt("orders.completed_at", reportCutoff)
    .limit(500);
  if (oldReportsError) throw new Error("Retention could not find expired report files");

  let reports = 0;
  for (const group of batches(oldReports ?? [])) {
    const removed = await db.storage.from(uploads.reportsBucket).remove(group.map((report) => report.report_storage_path as string));
    if (removed.error) throw new Error("Retention could not remove expired report files");
    const { count, error } = await db
      .from("screening_results")
      .update({ report_storage_path: null }, { count: "exact" })
      .in("id", group.map((report) => report.id))
      .not("report_storage_path", "is", null);
    if (error) throw new Error("Retention could not clear expired report references");
    reports += count ?? 0;
  }

  // Automatic reports (they quote the customer's text) go with the other reports.
  const { count: autoReports, error: autoReportError } = await db
    .from("auto_reports")
    .delete({ count: "exact" })
    .neq("status", "running")
    .lt("updated_at", reportCutoff);
  if (autoReportError) throw new Error("Retention could not remove expired automatic reports");
  reports += autoReports ?? 0;

  // Expire the written report while retaining the scan score.
  const { count: savedReports, error: savedReportError } = await db
    .from("scan_results")
    .update({ report_text: null, report_saved_at: null }, { count: "exact" })
    .not("report_text", "is", null)
    .lt("report_saved_at", new Date(now.getTime() - retention.savedReportDays * day).toISOString());
  if (savedReportError) throw new Error("Retention could not clear expired saved reports");

  const hkToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hong_Kong" }).format(now);
  const { count: guestRows, error: guestError } = await db
    .from("guest_scan_usage")
    .delete({ count: "exact" })
    .lt("usage_date", hkToday);
  if (guestError) throw new Error("Retention could not clear expired guest counters");

  // Clear any expired scan feedback that the background worker missed.
  const { error: purgeError } = await db.rpc("purge_model_jobs");
  if (purgeError) throw new Error("Retention could not purge expired scan drafts");

  const summary = { unpaid, sources, reports, savedReports: savedReports ?? 0, guestRows: guestRows ?? 0 };
  if (unpaid || sources || reports || savedReports || guestRows) await audit("retention_run", { detail: summary });
  return NextResponse.json(summary);
}
