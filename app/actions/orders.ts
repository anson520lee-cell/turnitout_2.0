"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { getSessionUser } from "@/lib/auth/session";
import { createAdminClient } from "@/lib/supabase/admin";
import { billableChars, currency, formatCredits, priceUsd, reportPrice, screeningPrice, toCredits } from "@/config/pricing";
import { reportService, serviceLabels } from "@/config/services";
import { bep20, hashHint, isBep20Hash } from "@/config/bep20";
import { acceptsClaims, isDirectPayMethod, manualPayments, orderAmountText } from "@/config/payments";
import { freeReport, uploads } from "@/config/app";
import { ipHash } from "@/lib/network";
import {
  freeReportOrderInput,
  paymentClaimInput,
  screeningOrderInput,
  screeningTextOrderInput,
  uuid,
} from "@/lib/validation/schemas";
import { docxWordCount, extensionOk, safeFileName, sniff } from "@/lib/storage/files";
import { autoTitle } from "@/lib/orders/limits";
import { countWords, appUrl, shortId } from "@/lib/utils";
import { audit } from "@/lib/audit";
import { consumeFreeReport, refundFreeReport } from "@/lib/free-report";
import { notifyOwner } from "@/lib/notify";
import { devPaymentsEnabled, isStripeConfigured, isSupabaseConfigured } from "@/lib/env";
import { stripe } from "@/lib/payments/stripe";
import { markOrderPaid } from "@/lib/payments/fulfil";
import { repriceUnpaid } from "@/lib/orders/reprice";
import { referenceTaken } from "@/lib/payments/reference-check";
import { payFirstFor } from "@/lib/payments/pay-first";
import { heldNote, releaseHeldCredits, returnNote } from "@/lib/orders/held-credits";
import type { Order } from "@/types/domain";

type Fail = { ok: false; message: string };

/** Guest submit message. Before accounts are connected, say so plainly instead of pointing at a sign-in that can't work yet. */
function signInMessage(): string {
  return isSupabaseConfigured
    ? "Please sign in or create a free account to submit this."
    : "Ordering opens as soon as accounts are connected. Nothing you pasted was sent or stored, so you can come back and paste it again.";
}

/** Unpaid orders one account may hold at once (keeps spam out of the owner's inbox). */
const MAX_UNPAID_ORDERS = 10;

async function tooManyUnpaid(userId: string): Promise<boolean> {
  const db = createAdminClient();
  const { count } = await db
    .from("orders")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("status", "awaiting_payment");
  return (count ?? 0) >= MAX_UNPAID_ORDERS;
}

const TOO_MANY_UNPAID = `You have ${MAX_UNPAID_ORDERS} unpaid orders. Pay for or cancel some of them before creating another.`;

/**
 * Owner test orders. An admin account (decided on the server from the
 * database role) places orders for free: the order is marked paid at once
 * with the "admin_free" provider, no credits are spent, and the title is
 * tagged so it is never mistaken for a real sale. Revenue totals skip
 * "admin_free" payments (lib/data/admin.ts).
 */
const ADMIN_TEST_PREFIX = "[管理員測試] ";

function isAdminUser(user: { profile: { role: string } }): boolean {
  return user.profile.role === "admin";
}

async function freeAdminPay(order: { id: string; price: number; currency: string }): Promise<void> {
  const res = await markOrderPaid({
    orderId: order.id,
    provider: "admin_free",
    providerPaymentId: `admin_free_${order.id}`,
    amount: order.price,
    currency: order.currency,
  });
  if (!res.ok) await audit("admin_free_order_failed", { orderId: order.id, detail: { reason: res.reason } });
}

/** Writing Refinement was removed on 2026-10-26: its old unpaid orders can't be paid any more. */
const REFINEMENT_REMOVED = "Writing Refinement is no longer offered, so this order can't be paid. Please cancel it; you can get a report instead.";

async function ownOrder(orderId: string, userId: string): Promise<Order | null> {
  if (!uuid.safeParse(orderId).success) return null;
  const db = createAdminClient();
  const { data } = await db
    .from("orders")
    .select("*")
    .eq("id", orderId)
    .eq("user_id", userId)
    .maybeSingle<Order>();
  return data;
}

/**
 * Report request: the customer pastes their text and presses Enter. The
 * server re-checks the length, sets the price from config and creates an
 * unpaid order holding the text. Pressing Enter under the dialog's notice is
 * the customer's confirmation that they may submit the text.
 */
export async function createScreeningTextOrder(input: unknown): Promise<{ ok: true; orderId: string } | Fail> {
  const user = await getSessionUser();
  if (!user) return { ok: false, message: signInMessage() };
  const parsed = screeningTextOrderInput.safeParse(input);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Invalid request." };
  if (await tooManyUnpaid(user.id)) return { ok: false, message: TOO_MANY_UNPAID };

  const text = parsed.data.text;
  const words = countWords(text);
  const chars = billableChars(text);
  const allowance = parsed.data.useDailyAllowance ? freeReport.maxChars : 0;
  if (allowance && chars <= allowance) return { ok: false, message: "Use the free report option for this text." };
  const price = reportPrice(chars, allowance);
  const db = createAdminClient();
  const title = (isAdminUser(user) ? ADMIN_TEST_PREFIX : "") + autoTitle("Report", chars, "characters");
  const { data: order, error } = allowance ? await db.rpc("create_daily_overage_order", {
    p_user: user.id, p_text: text, p_words: words, p_title: title, p_price: price,
    p_free_chars: allowance, p_ip_hash: await ipHash(), p_ip_limit: freeReport.perNetworkLimit,
  }) : await db
    .from("orders")
    .insert({
      user_id: user.id,
      service_type: reportService,
      title,
      price,
      currency,
      word_count: words,
      source_text: text,
      integrity_confirmed: true,
    })
    .select("id")
    .single();
  if (error?.code === "P4001" || error?.code === "P4002") {
    return { ok: false, message: "Today's free allowance is already used for this account or network. Open your existing order or choose a regular paid report." };
  }
  if (error || !order) return { ok: false, message: "We couldn't create your report request. Please try again." };

  await audit("order_created", { actorId: user.id, orderId: order.id, detail: { service: reportService, words, chars, source: "paste" } });
  if (isAdminUser(user)) {
    await freeAdminPay({ id: order.id, price, currency });
    revalidatePath("/orders");
    return { ok: true, orderId: order.id };
  }
  notifyOwner("order_created", {
    order: shortId(order.id),
    service: serviceLabels[reportService],
    words,
    characters: chars,
    amount: formatCredits(price),
    email: user.email,
  });
  revalidatePath("/orders");
  return { ok: true, orderId: order.id };
}

/**
 * The daily free report: the same automatic report as a paid one, for texts up
 * to freeReport.maxChars, once a day per account (and a few per network
 * address). The order is created at price 0 and marked paid at once with the
 * "free_daily" provider, so the order page starts the live scan right away.
 * An admin account has no daily limit.
 */
export async function createFreeReportOrder(input: unknown): Promise<{ ok: true; orderId: string } | Fail> {
  const user = await getSessionUser();
  if (!user) return { ok: false, message: signInMessage() };
  const parsed = freeReportOrderInput.safeParse(input);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Invalid request." };

  const text = parsed.data.text;
  const words = countWords(text);
  const chars = billableChars(text);
  const db = createAdminClient();
  const { data: order, error } = await db
    .from("orders")
    .insert({
      user_id: user.id,
      service_type: reportService,
      title: (isAdminUser(user) ? ADMIN_TEST_PREFIX : "") + autoTitle("Daily free report", chars, "characters"),
      price: 0,
      currency,
      word_count: words,
      source_text: text,
      integrity_confirmed: true,
    })
    .select("id")
    .single();
  if (error || !order) return { ok: false, message: "We couldn't create your free report. Please try again." };

  if (!isAdminUser(user)) {
    const taken = await consumeFreeReport(order.id, user.id);
    if (taken !== "ok") {
      await db.from("orders").delete().eq("id", order.id);
      return {
        ok: false,
        message:
          taken === "used"
            ? "You've used today's free report. It comes back at midnight Hong Kong time, or you can get a full report with credits."
            : taken === "network"
              ? "Today's free reports from this network are used up. Try again tomorrow, or get a full report with credits."
              : "We couldn't check your free report allowance. Please try again.",
      };
    }
  }

  const res = await markOrderPaid({
    orderId: order.id,
    provider: "free_daily",
    providerPaymentId: `free_daily_${order.id}`,
    amount: 0,
    currency,
  });
  if (!res.ok || !res.newlyPaid) {
    await refundFreeReport(order.id);
    await db.from("orders").delete().eq("id", order.id);
    return { ok: false, message: "We couldn't start your free report. Your allowance was not used; please try again." };
  }
  await audit("order_created", { actorId: user.id, orderId: order.id, detail: { service: reportService, words, chars, source: "paste", free: true } });
  revalidatePath("/orders");
  return { ok: true, orderId: order.id };
}

/**
 * Legacy step 1 of a file-upload screening order: create the order and issue
 * a signed upload URL for exactly one path. The UI now uses
 * createScreeningTextOrder; this stays so older clients fail gracefully.
 */
export async function createScreeningOrder(input: unknown): Promise<
  { ok: true; orderId: string; uploadUrl: string } | Fail
> {
  const user = await getSessionUser();
  if (!user) return { ok: false, message: "Please sign in again." };

  const parsed = screeningOrderInput.safeParse(input);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Invalid order." };
  const v = parsed.data;
  if (await tooManyUnpaid(user.id)) return { ok: false, message: TOO_MANY_UNPAID };

  if (!extensionOk(v.fileName) || !(uploads.allowedMimeTypes as readonly string[]).includes(v.mimeType)) {
    return { ok: false, message: "Only PDF or DOCX files are accepted." };
  }
  if (v.fileSize > uploads.maxBytes) {
    return { ok: false, message: `That file is larger than ${uploads.maxBytes / 1024 / 1024} MB.` };
  }

  const db = createAdminClient();
  const { data: order, error } = await db
    .from("orders")
    .insert({
      user_id: user.id,
      service_type: v.serviceType,
      title: v.title,
      price: screeningPrice(v.serviceType),
      currency,
      instructions: v.notes || null,
      integrity_confirmed: true,
    })
    .select("id")
    .single();
  if (error || !order) return { ok: false, message: "We couldn't create the order. Please try again." };

  const path = `${user.id}/${order.id}/${crypto.randomUUID()}-${safeFileName(v.fileName)}`;
  const { data: signed, error: upErr } = await db.storage
    .from(uploads.documentsBucket)
    .createSignedUploadUrl(path);
  if (upErr || !signed) {
    await db.from("orders").delete().eq("id", order.id);
    return { ok: false, message: "We couldn't prepare the upload. Please try again." };
  }

  await db.from("order_files").insert({
    order_id: order.id,
    storage_path: path,
    file_name: safeFileName(v.fileName),
    mime_type: v.mimeType,
    file_size: v.fileSize,
  });
  await audit("order_created", { actorId: user.id, orderId: order.id, detail: { service: v.serviceType } });
  return { ok: true, orderId: order.id, uploadUrl: signed.signedUrl };
}

/**
 * Step 2: after the browser uploads, verify the stored object ourselves
 * (real size, magic bytes) and record the word count for DOCX.
 */
export async function confirmUpload(orderId: string): Promise<{ ok: true } | Fail> {
  const user = await getSessionUser();
  if (!user) return { ok: false, message: "Please sign in again." };
  const order = await ownOrder(orderId, user.id);
  if (!order || order.status !== "awaiting_payment") return { ok: false, message: "Order not found." };

  const db = createAdminClient();
  const { data: file } = await db
    .from("order_files")
    .select("*")
    .eq("order_id", order.id)
    .single();
  if (!file) return { ok: false, message: "Upload record missing." };

  const { data: blob, error } = await db.storage.from(uploads.documentsBucket).download(file.storage_path);
  if (error || !blob) return { ok: false, message: "The upload didn't arrive. Please try again." };

  const buf = Buffer.from(await blob.arrayBuffer());
  const kind = sniff(buf.subarray(0, 8));
  const expected = file.mime_type === "application/pdf" ? "pdf" : "docx";
  if (buf.length > uploads.maxBytes || kind !== expected) {
    await db.storage.from(uploads.documentsBucket).remove([file.storage_path]);
    await db.from("orders").update({ status: "cancelled", cancelled_at: new Date().toISOString() }).eq("id", order.id);
    return { ok: false, message: "That file doesn't look like a valid PDF or DOCX. Please export it again and retry." };
  }

  const words = kind === "docx" ? await docxWordCount(buf) : null;
  await db
    .from("order_files")
    .update({ file_size: buf.length, verified: true })
    .eq("id", file.id);
  await db.from("orders").update({ word_count: words, updated_at: new Date().toISOString() }).eq("id", order.id);
  return { ok: true };
}

/**
 * Pays an order with credits: spends the price in one atomic step (only if the
 * balance covers it), then marks the order paid through the same path as every
 * other payment. If marking it paid fails, the credits are returned.
 */
export async function payOrderWithCredits(orderId: string): Promise<{ ok: true } | Fail> {
  const user = await getSessionUser();
  if (!user) return { ok: false, message: "Please sign in again." };
  const found = await ownOrder(orderId, user.id);
  if (!found) return { ok: false, message: "Order not found." };
  if (found.status !== "awaiting_payment") return { ok: false, message: "This order has already been paid or closed." };
  if (found.service_type === "refinement") return { ok: false, message: REFINEMENT_REMOVED };
  // An order made before a price change is charged the current price, never the old one.
  const order = await repriceUnpaid(found);
  if (order.service_type !== "refinement" && !order.source_text) {
    const admin = createAdminClient();
    const { data: file } = await admin.from("order_files").select("verified").eq("order_id", order.id).maybeSingle();
    if (!file?.verified) return { ok: false, message: "Your document hasn't finished uploading. Please upload it again." };
  }
  if (await hasPendingClaim(order.id)) {
    return { ok: false, message: "You've already reported a payment for this order. We're confirming it now." };
  }

  const db = createAdminClient();
  const credits = toCredits(order.price);
  const { data: tx, error } = await db.rpc("credit_spend", {
    p_user: user.id,
    p_amount: credits,
    p_order: order.id,
    p_note: `Order ${shortId(order.id)}`,
  });
  if (error) return { ok: false, message: "We couldn't use your credits. Please try again." };
  if (!tx) {
    const { data: acct } = await db.from("credit_accounts").select("balance").eq("user_id", user.id).maybeSingle<{ balance: number }>();
    const have = acct?.balance ?? 0;
    return {
      ok: false,
      message: `Not enough credits: this order needs ${credits.toLocaleString("en-US")} and you have ${have.toLocaleString("en-US")}. Top up on the Billing & Credits page.`,
    };
  }

  const res = await markOrderPaid({
    orderId: order.id,
    provider: "credits",
    providerPaymentId: String(tx),
    amount: order.price,
    currency: order.currency,
  });
  if (!res.ok || !res.newlyPaid) {
    // Nothing was bought: undo the payment record and give the credits back.
    await db.from("payments").delete().eq("provider", "credits").eq("provider_payment_id", String(tx));
    await db.rpc("credit_add", {
      p_user: user.id,
      p_amount: credits,
      p_kind: "refund",
      p_order: order.id,
      p_topup: null,
      p_note: `Refund: order ${shortId(order.id)} could not be paid`,
    });
    revalidatePath(`/orders/${order.id}`);
    return { ok: false, message: res.ok ? "This order has already been paid or closed. Your credits were returned." : "We couldn't complete the payment. Your credits were returned; please try again." };
  }

  notifyOwner("payment_confirmed", {
    order: shortId(order.id),
    service: serviceLabels[order.service_type],
    method: "Credits",
    amount: formatCredits(order.price),
    email: user.email,
  });
  revalidatePath(`/orders/${order.id}`);
  revalidatePath("/orders");
  revalidatePath("/billing");
  return { ok: true };
}

/** Creates a Stripe Checkout Session from the stored order price and redirects. */
export async function startCheckout(orderId: string): Promise<Fail> {
  const user = await getSessionUser();
  if (!user) return { ok: false, message: "Please sign in again." };
  const order = await ownOrder(orderId, user.id);
  if (!order) return { ok: false, message: "Order not found." };
  if (order.status !== "awaiting_payment") return { ok: false, message: "This order has already been paid or closed." };
  if (order.service_type === "refinement") return { ok: false, message: REFINEMENT_REMOVED };
  // Report requests carry pasted text; only legacy file orders need a verified upload.
  if (!order.source_text) {
    const db = createAdminClient();
    const { data: file } = await db.from("order_files").select("verified").eq("order_id", order.id).maybeSingle();
    if (!file?.verified) return { ok: false, message: "Your document hasn't finished uploading. Please upload it again." };
  }
  if (await hasPendingClaim(order.id)) {
    return { ok: false, message: "You've already reported a payment for this order. We're confirming it now." };
  }
  if (!isStripeConfigured()) {
    return { ok: false, message: "Online payment isn't configured yet. Please contact support to complete this order." };
  }

  let url: string | null = null;
  try {
    const session = await stripe().checkout.sessions.create({
      mode: "payment",
      customer_email: user.email,
      client_reference_id: order.id,
      metadata: { order_id: order.id },
      payment_intent_data: { metadata: { order_id: order.id } },
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: order.currency,
            unit_amount: order.price,
            product_data: {
              name: serviceLabels[order.service_type],
              description: `Order ${shortId(order.id)}`,
            },
          },
        },
      ],
      success_url: `${appUrl()}/orders/${order.id}?checkout=success`,
      cancel_url: `${appUrl()}/orders/${order.id}?checkout=cancelled`,
    });
    url = session.url;
    await audit("checkout_started", { actorId: user.id, orderId: order.id });
  } catch {
    return { ok: false, message: "We couldn't start checkout. Please try again in a moment." };
  }
  if (!url) return { ok: false, message: "Checkout is unavailable right now." };
  redirect(url);
}

async function hasPendingClaim(orderId: string): Promise<boolean> {
  const db = createAdminClient();
  const { count } = await db
    .from("payment_claims")
    .select("id", { count: "exact", head: true })
    .eq("order_id", orderId)
    .eq("status", "pending");
  return (count ?? 0) > 0;
}

const BLOCKED_MESSAGE = "Alipay payment isn't available for this account because an earlier transaction number couldn't be found. Please pay with credits or contact support.";

const DUPLICATE_REFERENCE = "This transaction number has already been submitted. If it was for this order, we're confirming it now; there's no need to send it again.";

/** Credits on the account right now (server-side read). */
async function balanceOf(userId: string): Promise<number> {
  const db = createAdminClient();
  const { data } = await db.from("credit_accounts").select("balance").eq("user_id", userId).maybeSingle<{ balance: number }>();
  return data?.balance ?? 0;
}

/**
 * Pays one order directly (Alipay): the customer has paid outside the site and
 * tells us the transaction number. Credits already on the account are used
 * first: they are taken now, and only the rest of the price is paid by Alipay
 * (`useCredits` is the number the popup showed, so the customer is never asked
 * for one amount and charged another). No top-up minimum.
 *
 * The report starts straight away and the admin checks the payment later
 * (lib/payments/pay-first.ts), with any number of unchecked payments on the
 * account, whatever the number looks like. An account whose number
 * was marked fake can't pay orders by Alipay. A claim rejected before its
 * order started gives the credits back.
 */
export async function submitPaymentClaim(orderId: string, method: string, reference: string, useCredits = 0, quotedUsd?: number): Promise<{ ok: true; started: boolean } | Fail> {
  const user = await getSessionUser();
  if (!user) return { ok: false, message: "Please sign in again." };
  const parsed = paymentClaimInput.safeParse({ orderId, method, reference });
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Check the payment details." };
  const v = parsed.data;
  if (!isDirectPayMethod(v.method) || !acceptsClaims(manualPayments[v.method])) {
    return { ok: false, message: "That payment method isn't available for single orders. Please pay with credits." };
  }

  const found = await ownOrder(v.orderId, user.id);
  if (!found) return { ok: false, message: "Order not found." };
  if (found.status !== "awaiting_payment") return { ok: false, message: "This order has already been paid or closed." };
  if (found.service_type === "refinement") return { ok: false, message: REFINEMENT_REMOVED };
  if (await hasPendingClaim(found.id)) {
    return { ok: false, message: "You've already reported a payment for this order. We're confirming it now." };
  }
  const crypto = v.method === bep20.method;
  if (crypto) {
    if (!isBep20Hash(v.reference)) return { ok: false, message: hashHint };
    v.reference = v.reference.toLowerCase();
  }
  const payFirst = crypto ? "review" : await payFirstFor(user.id);
  if (payFirst === "blocked") return { ok: false, message: BLOCKED_MESSAGE };
  // The claim is for the price shown in the popup: the current one, never an older stored price.
  const order = await repriceUnpaid(found);
  const price = toCredits(order.price);
  const balance = await balanceOf(user.id);
  if (!crypto && balance >= price) {
    return { ok: false, message: "You have enough credits for this order, so it is paid with credits. Close this window and press Pay with credits." };
  }
  // Credits first, Alipay for the rest. The popup must have shown the same split.
  const use = crypto && balance >= price ? 0 : balance;
  if (crypto && quotedUsd !== priceUsd((price - use) * 100)) return { ok: false, message: "The quoted amount changed. Refresh the order, or contact support if you already paid." };
  if (Number(useCredits) !== use) {
    revalidatePath(`/orders/${order.id}`);
    return {
      ok: false,
      message: `Your credit balance has changed, so the amount to pay is now ${orderAmountText(v.method, (price - use) * 100)}. Close this window to see it. If you already paid the old amount, contact support.`,
    };
  }
  // One transfer can't pay for two things (another order, a top-up, or this order twice).
  if (await referenceTaken(v.method, v.reference)) return { ok: false, message: DUPLICATE_REFERENCE };

  const db = createAdminClient();
  if (crypto) {
    const { data: claimId, error } = await db.rpc("submit_bep20_order_claim", {
      p_user: user.id, p_order: order.id, p_price: order.price, p_use: use,
      p_hash: v.reference, p_note: heldNote(order.id, manualPayments[v.method].label),
    });
    if (error?.code === "23505") return { ok: false, message: DUPLICATE_REFERENCE };
    if (error || !claimId) return { ok: false, message: "We couldn't record this payment. Refresh the order and check its status before trying again." };
    await audit("payment_claim_submitted", { actorId: user.id, orderId: order.id, detail: { claim: claimId, method: v.method, creditsUsed: use, started: false } });
    notifyOwner("payment_submitted", { order: shortId(order.id), method: manualPayments[v.method].label,
      amount: orderAmountText(v.method, (price-use)*100), transaction: v.reference, email: user.email, check: appUrl() + "/admin" });
    revalidatePath(`/orders/${order.id}`);
    revalidatePath("/orders");
    revalidatePath("/billing");
    return { ok: true, started: false };
  }
  if (use > 0) {
    const { data: tx } = await db.rpc("credit_spend", {
      p_user: user.id,
      p_amount: use,
      p_order: order.id,
      p_note: heldNote(order.id, manualPayments[v.method].label),
    });
    if (!tx) return { ok: false, message: "Your credit balance has changed. Close this window to see the new amount." };
  }
  // Exactly what this request took: another request's credits on the same order are not this one's to return.
  const giveBack = async () => {
    if (use > 0) {
      await db.rpc("credit_add", {
        p_user: user.id,
        p_amount: use,
        p_kind: "refund",
        p_order: order.id,
        p_topup: null,
        p_note: returnNote(order.id, "payment not recorded"),
      });
    }
  };
  const { data: claim, error } = await db
    .from("payment_claims")
    .insert({
      order_id: order.id,
      user_id: user.id,
      method: v.method,
      payer_reference: v.reference,
      // Always the server-side amount, never one from the browser: the part of the price not paid with credits.
      amount: (price - use) * 100,
    })
    .select("id")
    .single();
  if (error || !claim) {
    await giveBack();
    if (error?.code === "23505") {
      // payment_claims_reference (migration 0021): the same number arrived twice at once.
      if (error.message?.includes("reference")) return { ok: false, message: DUPLICATE_REFERENCE };
      // payment_claims_one_pending: a double submit on this order.
      return { ok: false, message: "You've already reported a payment for this order. We're confirming it now." };
    }
    return { ok: false, message: "We couldn't record your payment details. Please try again." };
  }

  // Start the report now; the admin checks the payment later.
  let started = false;
  if (payFirst === "now") {
    const res = await markOrderPaid({
      orderId: order.id,
      provider: v.method,
      providerPaymentId: claim.id,
      amount: order.price,
      currency: order.currency,
    });
    if (res.ok && !res.newlyPaid && !res.duplicate) {
      // The order was paid or closed another way a moment ago: this claim pays for nothing.
      await db.from("payments").delete().eq("provider", v.method).eq("provider_payment_id", claim.id);
      await db.from("payment_claims").update({ status: "rejected", admin_note: "Order was already paid or closed" }).eq("id", claim.id);
      await releaseHeldCredits(order.id, user.id, "was already paid or closed");
      revalidatePath(`/orders/${order.id}`);
      return { ok: false, message: "This order has just been paid or closed, so this payment wasn't used. If you paid by Alipay, contact support for a refund." };
    }
    // If marking it paid failed, the claim simply waits for the admin like before.
    started = res.ok && Boolean(res.newlyPaid);
  }

  await audit("payment_claim_submitted", { actorId: user.id, orderId: order.id, detail: { claim: claim.id, method: v.method, creditsUsed: use, started } });
  notifyOwner("payment_submitted", {
    status: started ? "Report already started. Check this payment when you have time." : "Waiting for you: nothing starts until you confirm.",
    order: shortId(order.id),
    service: serviceLabels[order.service_type],
    method: manualPayments[v.method].label,
    amount: orderAmountText(v.method, (price - use) * 100) + (use ? ` + ${use} credit${use === 1 ? "" : "s"} from balance` : ""),
    transaction: v.reference,
    email: user.email,
    check: `${appUrl()}/admin`,
  });
  revalidatePath(`/orders/${order.id}`);
  revalidatePath("/orders");
  revalidatePath("/billing");
  return { ok: true, started };
}

/** Development only: simulate a verified payment. Disabled in production builds. */
export async function devMarkPaid(orderId: string): Promise<{ ok: true } | Fail> {
  if (!devPaymentsEnabled()) return { ok: false, message: "Not available." };
  const user = await getSessionUser();
  if (!user) return { ok: false, message: "Please sign in again." };
  const order = await ownOrder(orderId, user.id);
  if (!order) return { ok: false, message: "Order not found." };
  if (order.service_type === "refinement") return { ok: false, message: REFINEMENT_REMOVED };
  const res = await markOrderPaid({
    orderId: order.id,
    provider: "dev",
    providerPaymentId: `dev_${order.id}`,
    amount: order.price,
    currency: order.currency,
  });
  revalidatePath(`/orders/${order.id}`);
  return res.ok ? { ok: true } : { ok: false, message: res.reason ?? "Failed" };
}

export async function cancelUnpaidOrder(orderId: string): Promise<{ ok: true } | Fail> {
  const user = await getSessionUser();
  if (!user) return { ok: false, message: "Please sign in again." };
  const order = await ownOrder(orderId, user.id);
  if (!order || order.status !== "awaiting_payment") return { ok: false, message: "Only unpaid orders can be cancelled here." };
  if (await hasPendingClaim(order.id)) {
    return { ok: false, message: "You've reported a payment for this order, so it can't be cancelled here. Please contact support." };
  }
  const db = createAdminClient();
  const { data: files } = await db.from("order_files").select("storage_path").eq("order_id", order.id);
  const now = new Date().toISOString();
  // Only an order that is still unpaid can be cancelled: if it was paid a moment ago (another tab, a slow click) it
  // must keep its text and carry on, not be cancelled and wiped.
  const { data: closed } = await db
    .from("orders")
    .update({ status: "cancelled", cancelled_at: now, source_deleted_at: files?.length ? now : null, source_text: null })
    .eq("id", order.id)
    .eq("status", "awaiting_payment")
    .select("id");
  if (!closed?.length) {
    revalidatePath(`/orders/${order.id}`);
    return { ok: false, message: "This order has just been paid or closed, so it can't be cancelled." };
  }
  if (files?.length) await db.storage.from(uploads.documentsBucket).remove(files.map((f) => f.storage_path));
  await audit("order_cancelled_by_user", { actorId: user.id, orderId: order.id });
  revalidatePath("/orders");
  revalidatePath(`/orders/${order.id}`);
  return { ok: true };
}
