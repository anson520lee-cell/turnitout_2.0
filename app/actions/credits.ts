"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getSessionUser } from "@/lib/auth/session";
import { createAdminClient } from "@/lib/supabase/admin";
import { stripe } from "@/lib/payments/stripe";
import { isStripeConfigured, newCryptoPaymentsPaused } from "@/lib/env";
import { acceptsNewCryptoPayments, availableCoins, coinMinUsd, createPayment } from "@/lib/payments/nowpayments";
import { acceptsClaims, claimReference, isCryptoMethod, isPayFirstTopupMethod, MANUAL_PAYMENT_METHODS, manualAmountText, manualPayments } from "@/config/payments";
import { formatUSD, topUp, topUpAmountError, topUpCurrency, usdToCredits } from "@/config/pricing";
import { bep20, bep20TopupError, hashHint, isBep20Hash } from "@/config/bep20";
import { audit } from "@/lib/audit";
import { notifyOwner } from "@/lib/notify";
import { appUrl, shortId } from "@/lib/utils";
import { autoConfirmTopup, isAutoMethod } from "@/lib/payments/stable-topups";
import { referenceTaken } from "@/lib/payments/reference-check";
import { markedFake } from "@/lib/payments/pay-first";
import { notifyCustomer } from "@/lib/notify-customer";

type Fail = { ok: false; message: string };

const MAX_OPEN_TOPUPS = 5;
const DUPLICATE_REFERENCE = "This payment reference has already been submitted. If your credits haven't arrived yet, we're still confirming it; there's no need to send it again.";

/** Whole-dollar amount rules: crypto takes any amount from US$10; PayPal, Alipay and card take the presets (from US$5). */
function amountProblem(usd: number, crypto: boolean): string | null {
  const base = topUpAmountError(usd, crypto);
  if (base) return base;
  if (!crypto && !(topUp.presetsOtherUsd as readonly number[]).includes(usd)) {
    return `Choose one of ${topUp.presetsOtherUsd.map(formatUSD).join(", ")}${newCryptoPaymentsPaused() ? "." : ", or pay with crypto to enter your own amount."}`;
  }
  return null;
}

async function tooManyOpen(userId: string): Promise<boolean> {
  const db = createAdminClient();
  const { count } = await db
    .from("credit_topups")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .in("status", ["pending"]);
  return (count ?? 0) >= MAX_OPEN_TOPUPS;
}

/** Card / Google Pay: creates the top-up row and a Stripe Checkout Session in US dollars. */
export async function startTopupCheckout(usd: number): Promise<Fail> {
  const user = await getSessionUser();
  if (!user) return { ok: false, message: "Please sign in again." };
  const problem = amountProblem(Number(usd), false);
  if (problem) return { ok: false, message: problem };
  if (!isStripeConfigured()) return { ok: false, message: "Card payment isn't available yet. Please use another method." };

  const db = createAdminClient();
  const credits = usdToCredits(usd);
  const { data: row, error } = await db
    .from("credit_topups")
    .insert({ user_id: user.id, usd, amount: credits, method: "stripe", status: "awaiting_payment" })
    .select("id")
    .single();
  if (error || !row) return { ok: false, message: "We couldn't start the top-up. Please try again." };

  let url: string | null = null;
  try {
    const session = await stripe().checkout.sessions.create({
      mode: "payment",
      customer_email: user.email,
      client_reference_id: row.id,
      metadata: { topup_id: row.id },
      payment_intent_data: { metadata: { topup_id: row.id } },
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: topUpCurrency,
            unit_amount: usd * 100,
            product_data: { name: `${credits.toLocaleString("en-US")} credits`, description: `Top-up ${shortId(row.id)}` },
          },
        },
      ],
      success_url: `${appUrl()}/billing?checkout=success`,
      cancel_url: `${appUrl()}/billing?checkout=cancelled`,
    });
    url = session.url;
    await audit("topup_checkout_started", { actorId: user.id, detail: { topup: row.id, usd } });
  } catch {
    await db.from("credit_topups").update({ status: "cancelled" }).eq("id", row.id);
    return { ok: false, message: "We couldn't start checkout. Please try again in a moment." };
  }
  if (!url) return { ok: false, message: "Checkout is unavailable right now." };
  redirect(url);
}

const claimInput = z.object({
  usd: z.number(),
  method: z.enum(MANUAL_PAYMENT_METHODS, { message: "Choose how you paid." }),
  reference: z
    .string()
    .trim()
    .min(claimReference.min, "Enter your payment reference so we can find your payment.")
    .max(claimReference.max, `Keep the reference under ${claimReference.max} characters.`),
});

/**
 * PayPal / Alipay / USDT / USDC / Bitcoin: the customer has paid outside the site and
 * reports the reference. USDT (TRON) and USDC (Base) are checked on chain at
 * once and credited if the transfer matches (lib/payments/stable-topups).
 * Alipay, PayPal and the other methods that can't be checked automatically are
 * credited at once and checked by the admin later (lib/payments/pay-first.ts),
 * with any number of unchecked top-ups; the credits are taken back if the
 * payment never turns up, and that account then waits for a manual check
 * every time. Anything that doesn't match yet waits for an admin.
 */
export async function prepareBep20Topup(usd: number): Promise<{ ok: true; id: string } | Fail> {
  const user = await getSessionUser();
  if (!user) return { ok: false, message: "Please sign in again." };
  const problem = bep20TopupError(usd);
  if (problem || !acceptsClaims(manualPayments[bep20.method])) return { ok: false, message: problem ?? "This method is unavailable." };
  const { data, error } = await createAdminClient().rpc("prepare_bep20_quote", { p_user: user.id, p_usd: usd, p_credits: usdToCredits(usd) });
  if (error || !data) return { ok: false, message: "Could not reserve this transfer. Check your pending top-ups before sending funds." };
  return { ok: true, id: data };
}

export async function submitTopupClaim(usd: number, method: string, reference: string, quoteId?: string): Promise<{ ok: true; credited?: boolean } | Fail> {
  const user = await getSessionUser();
  if (!user) return { ok: false, message: "Please sign in again." };
  const parsed = claimInput.safeParse({ usd: Number(usd), method, reference });
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Check the payment details." };
  const v = parsed.data;
  if (v.method === bep20.method) {
    if (!isBep20Hash(v.reference)) return { ok: false, message: hashHint };
    v.reference = v.reference.toLowerCase();
  }
  const cfg = manualPayments[v.method];
  if (!acceptsClaims(cfg)) return { ok: false, message: "That payment method isn't available right now." };
  const problem = v.method === bep20.method ? bep20TopupError(v.usd) : amountProblem(v.usd, isCryptoMethod(v.method));
  if (problem) return { ok: false, message: problem };
  if (v.method === bep20.method) {
    const prepared = quoteId ? { ok: true as const, id: quoteId } : await prepareBep20Topup(v.usd);
    if (!prepared.ok) return prepared;
    const { data, error } = await createAdminClient().rpc("submit_bep20_topup", { p_user: user.id, p_quote: prepared.id, p_hash: v.reference });
    if (error?.code === "23505") return { ok: false, message: DUPLICATE_REFERENCE };
    if (error || !data) return { ok: false, message: "Could not record the transfer. Keep the transaction hash and check its status before retrying." };
    notifyOwner("payment_submitted", { topup: shortId(data), method: cfg.label, transaction: v.reference, email: user.email, check: appUrl() + "/admin" });
    revalidatePath("/billing");
    return { ok: true };
  }
  if (await tooManyOpen(user.id)) {
    return { ok: false, message: `You already have ${MAX_OPEN_TOPUPS} top-ups waiting to be confirmed. Please wait for those first.` };
  }

  // The same payment must not be claimed twice (a double click, a retry after a slow page, or a number already used
  // to pay an order): that would let one transfer be confirmed, and credited, twice.
  if (await referenceTaken(v.method, v.reference)) return { ok: false, message: DUPLICATE_REFERENCE };
  const db = createAdminClient();
  if (v.method === "alipay") {
    const { data, error } = await db.rpc("submit_alipay_topup", { p_user: user.id, p_usd: v.usd, p_credits: usdToCredits(v.usd), p_ref: v.reference });
    if (error?.code === "23505") return { ok: false, message: DUPLICATE_REFERENCE };
    if (error || !data) return { ok: false, message: "Could not record this top-up. Check your billing history before retrying." };
    notifyOwner("payment_submitted", { topup: shortId(data.id), method: cfg.label, amount: manualAmountText(v.method, v.usd), credits: usdToCredits(v.usd), transaction: v.reference, email: user.email, check: appUrl() + "/admin" });
    if (data.credited) notifyCustomer(user.id, "credits_added", { credits: usdToCredits(v.usd), amount: formatUSD(v.usd), method: cfg.label });
    revalidatePath("/billing");
    return { ok: true, credited: data.credited };
  }
  const { data: row, error } = await db
    .from("credit_topups")
    .insert({
      user_id: user.id,
      usd: v.usd,
      amount: usdToCredits(v.usd),
      method: v.method,
      status: "pending",
      payer_reference: v.reference,
    })
    .select("id,created_at")
    .single();
  if (error?.code === "23505") return { ok: false, message: DUPLICATE_REFERENCE };
  if (error || !row) return { ok: false, message: "We couldn't record your payment details. Please try again." };

  if (isAutoMethod(v.method)) {
    const r = await autoConfirmTopup({
      id: row.id,
      user_id: user.id,
      usd: v.usd,
      amount: usdToCredits(v.usd),
      method: v.method,
      status: "pending",
      payer_reference: v.reference,
      created_at: row.created_at,
    });
    if (r.status === "ok") {
      revalidatePath("/billing");
      return { ok: true, credited: true };
    }
  }

  if (isPayFirstTopupMethod(v.method) && !(await markedFake(user.id))) {
    // Credit now, check later: same SQL path as an admin confirm, but with nobody as reviewer, which marks it unchecked.
    const { data: balance } = await db.rpc("credit_confirm_topup", { p_topup: row.id, p_reviewer: null, p_provider_ref: null });
    if (typeof balance === "number" && balance >= 0) {
      await audit("topup_credited_before_check", { actorId: user.id, detail: { topup: row.id, method: v.method, usd: v.usd, credits: usdToCredits(v.usd) } });
      notifyOwner("payment_submitted", {
        status: "Credits already added. Check this payment when you have time.",
        topup: shortId(row.id),
        method: cfg.label,
        amount: manualAmountText(v.method, v.usd),
        credits: usdToCredits(v.usd),
        transaction: v.reference,
        email: user.email,
        check: `${appUrl()}/admin`,
      });
      notifyCustomer(user.id, "credits_added", { credits: usdToCredits(v.usd), amount: formatUSD(v.usd), method: cfg.label });
      revalidatePath("/billing");
      return { ok: true, credited: true };
    }
  }

  await audit("topup_claim_submitted", { actorId: user.id, detail: { topup: row.id, method: v.method, usd: v.usd } });
  notifyOwner("payment_submitted", {
    topup: shortId(row.id),
    method: cfg.label,
    amount: manualAmountText(v.method, v.usd),
    credits: usdToCredits(v.usd),
    email: user.email,
  });
  revalidatePath("/billing");
  return { ok: true };
}

const MAX_CRYPTO_PER_HOUR = 8;
const MAX_OPEN_CRYPTO = 3;

/**
 * Crypto top-up through NOWPayments (USDT, USDC, BTC). The browser sends only
 * the dollar amount and which coin; the server makes the top-up, asks
 * NOWPayments for the address and exact coin amount, and returns the id of the
 * payment page. Credits are added later, only by the signed webhook (or our
 * own check against the NOWPayments API), never by anything the browser says.
 */
export async function startCryptoPayment(usd: number, coinId: string): Promise<{ ok: true; id: string } | Fail> {
  const user = await getSessionUser();
  if (!user) return { ok: false, message: "Please sign in again." };
  if (!acceptsNewCryptoPayments()) return { ok: false, message: "Crypto payment is currently unavailable. Please use another method." };
  const problem = amountProblem(Number(usd), true);
  if (problem) return { ok: false, message: problem };
  const coin = (await availableCoins()).find((c) => c.id === coinId);
  if (!coin) return { ok: false, message: "Choose one of the listed coins and networks." };

  // NOWPayments won't take a payment below its own per-coin minimum (about US$9 to 15): say so with the number.
  const minUsd = await coinMinUsd(coin.id);
  if (minUsd !== null && usd < minUsd) {
    const needed = Math.ceil(minUsd);
    return { ok: false, message: `The smallest ${coin.asset} (${coin.network}) payment is about US$${needed}. Choose US$${needed} or more, or pick a coin with a lower minimum.` };
  }

  const db = createAdminClient();
  const since = new Date(Date.now() - 3600_000).toISOString();
  const [{ count: recent }, { count: open }] = await Promise.all([
    db.from("crypto_payments").select("id", { count: "exact", head: true }).eq("user_id", user.id).gte("created_at", since),
    db.from("crypto_payments").select("id", { count: "exact", head: true }).eq("user_id", user.id).in("status", ["waiting", "confirming"]).gt("expires_at", new Date().toISOString()),
  ]);
  if ((recent ?? 0) >= MAX_CRYPTO_PER_HOUR) return { ok: false, message: "You've started a lot of payments. Please wait a little before starting another." };
  if ((open ?? 0) >= MAX_OPEN_CRYPTO) return { ok: false, message: "You already have crypto payments waiting. Finish or let those expire first." };

  const credits = usdToCredits(usd);
  const { data: topup, error } = await db
    .from("credit_topups")
    .insert({ user_id: user.id, usd, amount: credits, method: "nowpayments", status: "awaiting_payment" })
    .select("id")
    .single();
  if (error || !topup) return { ok: false, message: "We couldn't start the payment. Please try again." };

  const fail = async (message: string): Promise<Fail> => {
    await db.from("credit_topups").update({ status: "cancelled" }).eq("id", topup.id);
    return { ok: false, message };
  };

  let created;
  try {
    created = await createPayment({ orderId: topup.id, usd, coin, callbackUrl: `${appUrl()}/api/payments/nowpayments/webhook` });
  } catch (e) {
    console.error("[nowpayments] create payment failed", e instanceof Error ? e.message : e);
    const m = e instanceof Error ? e.message.toLowerCase() : "";
    return fail(m.includes("minimal") || m.includes("amount")
      ? "That amount is too small for this coin. Try a larger amount or another coin."
      : "We couldn't create the payment right now. Please try again in a moment.");
  }

  const payAmount = Number(created.pay_amount);
  if (!created.payment_id || !created.pay_address || !Number.isFinite(payAmount) || payAmount <= 0) {
    return fail("We couldn't create the payment right now. Please try again in a moment.");
  }
  const expires = created.valid_until ?? created.expiration_estimate_date ?? new Date(Date.now() + 20 * 60_000).toISOString();
  const { data: row, error: insErr } = await db
    .from("crypto_payments")
    .insert({
      order_id: topup.id,
      topup_id: topup.id,
      user_id: user.id,
      usd,
      pay_currency: coin.id,
      network: coin.network,
      pay_amount: payAmount,
      pay_address: created.pay_address,
      np_payment_id: String(created.payment_id),
      status: "waiting",
      expires_at: new Date(expires).toISOString(),
      raw: created,
    })
    .select("id")
    .single();
  if (insErr || !row) {
    console.error("[nowpayments] saving payment failed", insErr?.message);
    return fail("We couldn't save the payment. Please try again.");
  }
  await audit("crypto_payment_started", { actorId: user.id, detail: { topup: topup.id, usd, coin: coin.id } });
  revalidatePath("/billing");
  return { ok: true, id: row.id };
}
