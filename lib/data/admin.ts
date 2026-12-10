import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { formatBytes } from "@/lib/utils";
import { assertAdmin } from "@/lib/auth/session";
import { reportOverall, reportScore, type AutoReportResult } from "@/lib/auto-report/stitch";
import { PAY_FIRST_TOPUP_METHODS } from "@/config/payments";
import { NOT_MONEY_PROVIDERS, revenueTotals, type RevenueOrderPayment } from "@/lib/payments/revenue";
import type { OrderStatus } from "@/lib/orders/status";
import type {
  AdminNote,
  Order,
  OrderFile,
  PaymentClaim,
  PaymentRow,
  Profile,
  RefinementResultRow,
  ScreeningResultRow,
} from "@/types/domain";

export type PendingClaimSummary = Pick<PaymentClaim, "id" | "method" | "amount" | "created_at">;

export type AdminOrder = Order & {
  has_source: boolean;
  characters: number | null;
  profiles: Pick<Profile, "email" | "display_name"> | null;
  /** Set when the customer has reported a manual payment that nobody has checked yet. */
  pending_claim?: PendingClaimSummary | null;
};

type QueueOrder = Pick<AdminOrder, "id" | "title" | "service_type" | "price" | "status" | "word_count" | "created_at" | "profiles" | "pending_claim">;

// Keyset pagination also covers installations with the default 1,000-row Data API cap.
async function readAll<T extends { id: string }>(fetchPage: (after: string | null) => PromiseLike<{ data: T[] | null; error: unknown }>) {
  const rows: T[] = [];
  let after: string | null = null;
  for (;;) {
    const { data, error } = await fetchPage(after);
    if (error) throw error;
    rows.push(...(data ?? []));
    if (!data || data.length < 400) return rows;
    after = data[data.length - 1].id;
  }
}

export async function adminMetrics() {
  await assertAdmin();
  const db = createAdminClient();
  // Hong Kong has no DST, so midnight HKT is always UTC+8.
  const hkDate = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Hong_Kong" });
  const todayIso = new Date(`${hkDate}T00:00:00+08:00`).toISOString();

  const count = (q: PromiseLike<{ count: number | null }>) => Promise.resolve(q).then((r) => r.count ?? 0);
  const [users, orders, ordersToday, queued, inScreening, completed, payments, topups, claimsPending] = await Promise.all([
    count(db.from("profiles").select("id", { count: "exact", head: true })),
    count(db.from("orders").select("id", { count: "exact", head: true })),
    count(db.from("orders").select("id", { count: "exact", head: true }).gte("created_at", todayIso)),
    count(db.from("orders").select("id", { count: "exact", head: true }).in("status", ["paid", "queued"])),
    count(db.from("orders").select("id", { count: "exact", head: true }).in("status", ["screening", "under_review", "processing", "report_ready"])),
    count(db.from("orders").select("id", { count: "exact", head: true }).eq("status", "completed")),
    readAll<{ id: string; amount: number; provider: string; order_status: string; claim_status: string | null; claim_amount: number | null; refunded: boolean }>((after) => {
      let query = db.from("admin_receipt_directory").select("id,amount,provider,order_status,claim_status,claim_amount,refunded").not("provider", "in", `(${NOT_MONEY_PROVIDERS.join(",")})`).order("id").limit(400);
      if (after) query = query.gt("id", after);
      return query;
    }),
    readAll<{ id: string; usd: number; method: string; reviewed_by: string | null }>((after) => {
      let query = db.from("credit_topups").select("id,usd,method,reviewed_by").eq("status", "confirmed").order("id").limit(400);
      if (after) query = query.gt("id", after);
      return query;
    }),
    count(db.from("payment_claims").select("id", { count: "exact", head: true }).eq("status", "pending")),
  ]);
  const revenue = revenueTotals(
    topups.map((t) => ({ usd: t.usd, unchecked: (PAY_FIRST_TOPUP_METHODS as readonly string[]).includes(t.method) && t.reviewed_by === null })),
    payments.map<RevenueOrderPayment>((p) => ({ provider: p.provider, amount: p.amount, orderStatus: p.order_status, claimStatus: p.claim_status, claimAmount: p.claim_amount ?? undefined, refundedToCredits: p.refunded })),
  );
  return { users, orders, ordersToday, queued, inScreening, completed, revenue, claimsPending };
}

export async function adminOrders(): Promise<QueueOrder[]> {
  await assertAdmin();
  const db = createAdminClient();
  const rows = await readAll<QueueOrder>((after) => {
    let query = db.from("admin_order_details").select("id,title,service_type,price,status,word_count,created_at,profiles,pending_claim")
      .or("status.in.(paid,queued,under_review,processing,screening,report_ready),pending_claim.not.is.null").order("id").limit(400);
    if (after) query = query.gt("id", after);
    return query;
  });
  return rows.sort((a,b) => b.created_at.localeCompare(a.created_at));
}

export async function adminOrderBundle(id: string) {
  await assertAdmin();
  const db = createAdminClient();
  const { data: order } = await db.from("admin_order_details").select("*").eq("id", id).maybeSingle<AdminOrder>();
  if (!order) return null;
  const [files, screening, refinement, payments, notes, events, claims, auto] = await Promise.all([
    db.from("order_files").select("*").eq("order_id", id),
    db.from("screening_results").select("*").eq("order_id", id).maybeSingle<ScreeningResultRow>(),
    db.from("refinement_results").select("*").eq("order_id", id).maybeSingle<RefinementResultRow>(),
    db.from("payments").select("*").eq("order_id", id).order("created_at"),
    db.from("admin_notes").select("*").eq("order_id", id).order("created_at"),
    db.from("audit_events").select("id,event,detail,created_at,actor_id").eq("order_id", id).order("created_at", { ascending: false }).limit(30),
    db.from("payment_claims").select("*").eq("order_id", id).order("created_at", { ascending: false }),
    db.from("auto_reports").select("status,total_pieces,error,updated_at,summary:result->summary").eq("order_id", id).maybeSingle(),
  ]);
  const autoRow = auto.data as { status: "running" | "done" | "failed"; total_pieces: number; error: string | null; updated_at: string; summary: AutoReportResult["summary"] | null } | null;
  return {
    order,
    /** The automatic report of this order; null for older hand-made reports and other services. */
    auto: autoRow ? { status: autoRow.status, totalPieces: autoRow.total_pieces, error: autoRow.error, updatedAt: autoRow.updated_at, summary: autoRow.summary ? { ...autoRow.summary, overall: reportOverall(autoRow.summary) } : null } : null,
    file: ((files.data ?? []) as OrderFile[])[0] ?? null,
    screening: screening.data,
    refinement: refinement.data,
    payments: (payments.data ?? []) as PaymentRow[],
    notes: (notes.data ?? []) as AdminNote[],
    /** Newest first. */
    claims: (claims.data ?? []) as PaymentClaim[],
    events: (events.data ?? []) as { id: number; event: string; detail: Record<string, unknown>; created_at: string }[],
  };
}

export type ActivityKind = "free_report" | "paid_report" | "refinement";

export interface ActivityRow {
  key: string;
  at: string;
  kind: ActivityKind;
  email: string | null;
  words: number | null;
  /** Exact AI score (0 to 100) for reports. */
  score: number | null;
  level: "low" | "moderate" | "elevated" | null;
  /** Everything else worth reading, as short "name: value" parts. */
  detail: string[];
  /** Set for orders: their id (opens the order, and the text can be fetched while it is still kept). */
  orderId: string | null;
  /** True while the submitted text is still stored (orders only). */
  hasText: boolean;
  status: OrderStatus | null;
  title: string | null;
  /** Credits charged (orders only). */
  price: number | null;
  /** A reported payment nobody has checked yet. */
  paymentToVerify: boolean;
}

type ActivityOrder = {
  id: string; service_type: string; price: number; status: OrderStatus; title: string; word_count: number | null;
  created_at: string; has_text: boolean; email: string | null; payment_pending: boolean; kind: ActivityKind;
  files: { file_name: string; file_size: number; verified: boolean }[];
  report_status: string | null; summary: AutoReportResult["summary"] | null;
};

export async function adminActivity(filters: { q: string; kind: string; status: string; level: string }, page: number, size: number) {
  await assertAdmin();
  const db = createAdminClient();
  let query = db.from("admin_activity_directory").select("id,service_type,price,status,title,word_count,created_at,email,has_text,report_status,summary,kind,payment_pending,files", { count: "exact" });
  if (filters.q) query = query.ilike("search_text", "%" + escapeSearch(filters.q) + "%");
  if (filters.kind && filters.kind !== "orders") query = query.eq("kind", filters.kind);
  if (filters.status) query = query.eq("status", filters.status);
  if (filters.level) query = query.eq("level", filters.level);
  const offset = (page - 1) * size;
  const { data: orders, count, error } = await query.order("created_at", { ascending: false }).order("id").range(offset, offset + size - 1);
  if (error) throw error;
  const rows: ActivityRow[] = [];
  for (const o of (orders ?? []) as unknown as ActivityOrder[]) {
    const auto = o.report_status;
    const sum = o.summary;
    const kind = o.kind;
    rows.push({
      key: `order-${o.id}`,
      at: o.created_at,
      kind,
      email: o.email,
      words: sum?.words ?? o.word_count,
      score: sum ? Math.round(reportScore(sum) * 100) : null,
      level: sum ? reportOverall(sum) : null,
      detail: sum
        ? [
            `${sum.high} high, ${sum.medium} medium, ${sum.uncertain} uncertain of ${sum.sentences} sentences`,
            `flagged ${Math.round(sum.flaggedShare * 100)}%`,
            `${sum.riskyParagraphs} of ${sum.paragraphs} paragraphs risky`,
            ...(auto && auto !== "done" ? [`report ${auto}`] : []),
          ]
        : auto
          ? [`report ${auto}`]
          : [],
      orderId: o.id,
      hasText: o.has_text,
      status: o.status,
      title: o.title,
      price: o.price,
      paymentToVerify: o.payment_pending && o.status === "awaiting_payment",
    });
    for (const f of o.files) {
      rows[rows.length - 1].detail.push(`file: ${f.file_name} (${formatBytes(f.file_size)}, ${f.verified ? "verified" : "unverified"})`);
    }
  }
  return { rows, total: count ?? 0 };
}

export function escapeSearch(value: string) {
  return value.slice(0, 200).replace(/[\\%_]/g, "\\$&");
}
