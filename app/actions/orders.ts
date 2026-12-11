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
import { drainCleanupObjects } from "@/lib/storage/cleanup";
import { consumeFreeReport, refundFreeReport } from "@/lib/free-report";
import { notifyOwner } from "@/lib/notify";
import { devPaymentsEnabled, isStripeConfigured, isSupabaseConfigured } from "@/lib/env";
import { stripe } from "@/lib/payments/stripe";
import { markOrderPaid } from "@/lib/payments/fulfil";
import { repriceUnpaid } from "@/lib/orders/reprice";
import { referenceTaken } from "@/lib/payments/reference-check";
import { payFirstFor } from "@/lib/payments/pay-first";
import { chunkText } from "@/lib/chunking";
import { PIECE_SIZE } from "@/lib/auto-report/stitch";
import { heldNote } from "@/lib/orders/held-credits";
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

  await audit("order_created", {
    actorId: user.id, orderId: order.id,
    detail: { service: reportService, words, chars, source: "paste", entry: parsed.data.entry },
  });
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
    // A lost response may follow a committed payment. Read back before releasing the allowance.
    const actual = await ownOrder(order.id, user.id);
    if (actual && ["paid", "queued", "screening", "completed"].includes(actual.status)) return { ok: true, orderId: order.id };
    if (!actual) return { ok: false, message: "Please check your order history before retrying." };
    await refundFreeReport(order.id);
    await db.rpc("cancel_unpaid_for_cleanup", { p_order: order.id, p_actor: user.id });
    return { ok: false, message: "We couldn't start your free report. Your allowance was not used; please try again." };
  }
  await audit("order_created", {
    actorId: user.id, orderId: order.id,
    detail: { service: reportService, words, chars, source: "paste", free: true, entry: parsed.data.entry },
  });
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
    await db.rpc("cancel_unpaid_for_cleanup", { p_order: order.id, p_actor: user.id });
    return { ok: false, message: "We couldn't prepare the upload. Please try again." };
  }

  const { error: fileError } = await db.from("order_files").insert({
    order_id: order.id,
    storage_path: path,
    file_name: safeFileName(v.fileName),
    mime_type: v.mimeType,
    file_size: v.fileSize,
  });
  if (fileError) {
    await db.rpc("cancel_unpaid_for_cleanup", { p_order: order.id, p_actor: user.id });
    return { ok: false, message: "Could not register the upload. Please try again." };
  }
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
    await db.rpc("cancel_unpaid_for_cleanup", { p_order: order.id, p_actor: user.id });
    await drainCleanupObjects(order.id).catch(() => undefined);
    return { ok: false, message: "That file doesn't look like a valid PDF or DOCX. Please export it again and retry." };
  }

  const words = kind === "docx" ? await docxWordCount(buf) : null;
  const { data: verified, error: saveError } = await db.rpc("confirm_source_upload", {
    p_order: order.id, p_user: user.id, p_file: file.id, p_bytes: buf.length, p_words: words,
  });
  return !saveError && verified ? { ok: true } : { ok: false, message: "Could not verify the upload. Refresh to check the order." };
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
  const { data: status, error } = await db.rpc("buy_order_with_credits", {
    p_user: user.id, p_order: order.id, p_price: order.price, p_size: PIECE_SIZE,
    p_pieces: order.source_text ? chunkText(order.source_text, PIECE_SIZE).length : 0,
  });
  if (error || status !== "paid") {
    if (status === "insufficient") {
      const have = await balanceOf(user.id);
      return { ok: false, message: `This order needs ${credits} credits. Your available balance is ${have}.` };
    }
    return { ok: false, message: "The order or payment status changed. Refresh to check it before paying." };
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
  const { data: claim, error } = await db.rpc("submit_alipay_order", {
    p_user: user.id, p_order: order.id, p_use: use, p_price: order.price, p_ref: v.reference,
    p_size: PIECE_SIZE, p_pieces: order.source_text ? chunkText(order.source_text, PIECE_SIZE).length : 0,
  });
  if (error?.code === "23505") return { ok: false, message: DUPLICATE_REFERENCE };
  if (claim?.state === "blocked") return { ok: false, message: BLOCKED_MESSAGE };
  if (error || claim?.state !== "started") return { ok: false, message: "The order or account balance changed. Refresh the order before retrying." };
  const started = true;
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
  const { data: closed, error } = await db.rpc("cancel_unpaid_for_cleanup", { p_order: order.id, p_actor: user.id });
  if (error || !closed) return { ok: false, message: "The order has changed or a payment is being checked. Refresh to see its status." };
  // Cancellation is committed. Any storage failure stays in the durable queue for another run.
  await drainCleanupObjects(order.id).catch(() => undefined);
  revalidatePath("/orders");
  revalidatePath(`/orders/${order.id}`);
  return { ok: true };
}
