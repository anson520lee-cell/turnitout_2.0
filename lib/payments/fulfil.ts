import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { audit } from "@/lib/audit";
import { chunkText } from "@/lib/chunking";
import { PIECE_SIZE } from "@/lib/auto-report/stitch";
import { enqueueRefinementDraft, localModelEnabled } from "@/lib/local-model/jobs";
import { localModel } from "@/config/app";
import type { Order } from "@/types/domain";

/**
 * Marks an order paid after a VERIFIED payment and hands it to the queue.
 * Verified means: a signature-checked Stripe webhook, or an admin who has
 * checked the account and confirmed a manual payment claim (provider is then
 * "alipay" | "payme" | "bank_transfer" and providerPaymentId the claim id).
 *
 * Idempotent: repeated webhook deliveries are harmless. `newlyPaid` is true
 * only for the call that actually moved the order out of awaiting_payment,
 * so callers can notify once. `duplicate` is true when this exact payment
 * was already recorded (a redelivery). A payment that is new but finds the
 * order already paid or cancelled (`!newlyPaid && !duplicate`) is money the
 * customer paid twice or too late: callers must flag it for a refund.
 */
export async function markOrderPaid(args: {
  orderId: string;
  provider: string;
  providerPaymentId: string;
  amount: number;
  currency: string;
}): Promise<{ ok: boolean; reason?: string; newlyPaid?: boolean; duplicate?: boolean; order?: Order }> {
  const db = createAdminClient();
  const { data: order } = await db
    .from("orders")
    .select("*")
    .eq("id", args.orderId)
    .single<Order>();
  if (!order) return { ok: false, reason: "order not found" };

  // Never trust an amount we did not set: it must equal the server-side price.
  if (args.amount !== order.price || args.currency.toLowerCase() !== order.currency) {
    await audit("payment_amount_mismatch", {
      orderId: order.id,
      detail: { expected: order.price, got: args.amount, currency: args.currency },
    });
    return { ok: false, reason: "amount mismatch" };
  }

  const { data: stored, error } = await db.rpc("record_external_order_payment", {
    p_order: order.id, p_provider: args.provider, p_ref: args.providerPaymentId, p_amount: args.amount,
    p_currency: args.currency, p_size: PIECE_SIZE, p_pieces: order.source_text ? chunkText(order.source_text, PIECE_SIZE).length : 0,
  });
  if (error || !stored) return { ok: false, reason: "update failed" };
  if (stored.state === "missing") return { ok: false, reason: "order not found" };
  if (stored.state === "mismatch") return { ok: false, reason: "amount mismatch" };
  if (stored.state !== "paid") return { ok: true, newlyPaid: false, duplicate: stored.state === "duplicate", order: { ...order, status: stored.status ?? order.status } };
  if (order.service_type === "refinement" && localModelEnabled() && localModel.refinementDrafts) {
    const queued = await enqueueRefinementDraft(order.id);
    if (queued.ok) await audit("model_draft_requested", { orderId: order.id });
  }
  return { ok: true, newlyPaid: true, duplicate: false, order };
}
