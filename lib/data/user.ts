import "server-only";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { withoutReportCalibration, type AutoReportResult } from "@/lib/auto-report/stitch";
import { ACTIVE_STATUSES } from "@/lib/orders/status";
import type { ReportRewrite } from "@/lib/auto-report/rewrite";
import type {
  Order,
  OrderFile,
  OrderSummary,
  PaymentClaim,
  PaymentRow,
  RefinementResultRow,
  ScreeningResultRow,
} from "@/types/domain";

export async function listOrders(userId: string, size: number, page = 1, filter = "all") {
  const db = await createClient();
  let query = db.from("orders").select("id,title,service_type,price,status,created_at", { count: "exact" }).eq("user_id", userId);
  if (filter === "active") query = query.in("status", ACTIVE_STATUSES);
  if (filter === "completed") query = query.eq("status", "completed");
  if (filter === "unpaid") query = query.eq("status", "awaiting_payment");
  const offset = (page - 1) * size;
  const { data, count, error } = await query.order("created_at", { ascending: false }).order("id").range(offset, offset + size - 1);
  if (error) throw error;
  const orders = (data ?? []) as OrderSummary[];
  const awaiting = orders.filter(o => o.status === "awaiting_payment").map(o => o.id);
  const pending = awaiting.length
    ? await db.from("payment_claims").select("order_id").eq("user_id", userId).eq("status", "pending").in("order_id", awaiting)
    : { data: [], error: null };
  if (pending.error) throw pending.error;
  return { orders, total: count ?? 0, pendingClaims: new Set((pending.data ?? []).map(c => String(c.order_id))) };
}

export async function personalOrderCounts() {
  const { data, error } = await (await createClient()).rpc("personal_order_counts").single<{ active: number; completed: number; unpaid: number; confirming: number }>();
  if (error || !data) throw error ?? new Error("Order totals unavailable");
  return data;
}

export async function getOrderBundle(id: string, userId: string) {
  const supabase = await createClient();
  const { data: order } = await supabase.from("orders").select("*").eq("id", id).eq("user_id", userId).maybeSingle<Order>();
  if (!order) return null;
  const [files, screening, refinement, payments, claims] = await Promise.all([
    supabase.from("order_files").select("*").eq("order_id", id),
    supabase.from("screening_results").select("id,order_id,provider,ai_indicator,ai_indicator_note,similarity_percentage,screening_completed_at,report_storage_path,report_file_name").eq("order_id", id).maybeSingle<Omit<ScreeningResultRow, "admin_notes" | "result_metadata">>(),
    supabase.from("refinement_results").select("*").eq("order_id", id).maybeSingle<RefinementResultRow>(),
    supabase.from("payments").select("*").eq("order_id", id).order("created_at"),
    supabase.from("payment_claims").select("*").eq("order_id", id).order("created_at", { ascending: false }),
  ]);
  return {
    order,
    file: ((files.data ?? []) as OrderFile[])[0] ?? null,
    screening: screening.data ?? null,
    refinement: refinement.data ?? null,
    payments: (payments.data ?? []) as PaymentRow[],
    /** Newest first. */
    claims: (claims.data ?? []) as PaymentClaim[],
  };
}

/**
 * The automatic report of an order, or null when the order has none (older orders were made by hand).
 * The page checks the viewer owns the order before calling this.
 */
export async function getAutoReport(orderId: string): Promise<{ status: "running" | "done" | "failed"; result: AutoReportResult | null; updatedAt: string } | null> {
  const { data } = await createAdminClient()
    .from("auto_reports")
    .select("status,result,updated_at")
    .eq("order_id", orderId)
    .maybeSingle<{ status: "running" | "done" | "failed"; result: AutoReportResult | null; updated_at: string }>();
  return data ? { status: data.status, result: data.result && withoutReportCalibration(data.result), updatedAt: data.updated_at } : null;
}

/**
 * The saved suggested rewrites of a report, or null when the rewrite column doesn't exist yet (migration 0023 not
 * applied): the report page then simply doesn't offer rewrites, instead of failing. `saved` is null until they are made.
 */
export async function getReportRewrite(orderId: string): Promise<{ saved: ReportRewrite | null } | null> {
  const { data, error } = await createAdminClient().from("auto_reports").select("rewrite").eq("order_id", orderId).maybeSingle<{ rewrite: ReportRewrite | null }>();
  return error ? null : { saved: data?.rewrite ?? null };
}
