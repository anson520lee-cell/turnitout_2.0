import type { Metadata } from "next";
import { NavigationLink as Link } from "@/components/ui/navigation-link";
import { notFound } from "next/navigation";
import { ArrowLeft, Info } from "lucide-react";
import { AppHeader } from "@/components/layout/app-header";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { buttonClasses } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { FormMessage } from "@/components/ui/field";
import { WaitingAnimation } from "@/components/ui/waiting";
import { OrderTimeline } from "@/components/orders/order-timeline";
import { OrderDetails } from "@/components/orders/order-details";
import { CreditPayPanel } from "@/components/billing/credit-pay-panel";
import { AutoRefresh } from "@/components/orders/auto-refresh";
import { DirectPay } from "@/components/orders/direct-pay";
import { ScreeningReport } from "@/components/reports/screening-report";
import { AutoReportView } from "@/components/reports/auto-report-view";
import { AutoReportRunner } from "@/components/reports/auto-report-runner";
import { estimateRefinementPlayback, estimateReportPlayback } from "@/lib/auto-report/playback-estimate";
import { RefinementResult } from "@/components/reports/refinement-result";
import { getAutoReport, getOrderBundle, getReportRewrite } from "@/lib/data/user";
import { getSessionUser } from "@/lib/auth/session";
import { canSkipAnimations } from "@/lib/auth/skip-animations";
import { rewriteCredits } from "@/lib/auto-report/rewrite";
import { ACTIVE_STATUSES, isScreening, statusMeta } from "@/lib/orders/status";
import { uuid } from "@/lib/validation/schemas";
import { serviceLabels } from "@/config/services";
import { billableChars, CREDITS_PER_USD, formatCredits, toCredits, topUp } from "@/config/pricing";
import { directPayMethods, manualPayments, orderAmountParts, paymentReference } from "@/config/payments";
import { devPaymentsEnabled } from "@/lib/env";
import { getCreditBalance } from "@/lib/credits";
import { repriceUnpaid } from "@/lib/orders/reprice";
import { creditsHeldFor } from "@/lib/orders/held-credits";
import { payFirstFor } from "@/lib/payments/pay-first";
import { reportExpired } from "@/lib/orders/report-availability";
import { formatDateTime, shortId } from "@/lib/utils";

export const metadata: Metadata = { title: "Order" };

export default async function OrderPage({ params, searchParams }: PageProps<"/orders/[id]">) {
  const { id } = await params;
  const sp = await searchParams;
  if (!uuid.safeParse(id).success) notFound();
  const viewer = await getSessionUser();
  if (!viewer) notFound();
  const bundle = await getOrderBundle(id, viewer.id);
  if (!bundle) notFound();
  const { file, screening, refinement, payments, claims } = bundle;
  // An unpaid order made before a price change shows (and is charged) the current price.
  const order = await repriceUnpaid(bundle.order);
  const screeningOrder = isScreening(order.service_type);
  const unpaid = order.status === "awaiting_payment";
  const freeChars = order.daily_free_chars ?? 0;
  const pendingClaim = unpaid ? claims.find((c) => c.status === "pending") ?? null : null;
  // Back from Stripe before its webhook has marked the order paid: wait for
  // it (the page refreshes itself) instead of offering to pay again.
  const confirmingCard = sp.checkout === "success" && unpaid && !pendingClaim;
  const rejectedClaim = unpaid && !pendingClaim && claims[0]?.status === "rejected" ? claims[0] : null;
  // Reports are made automatically, piece by piece, while this page is open.
  const expired = reportExpired(order);
  const auto = screeningOrder && !expired ? await getAutoReport(order.id) : null;
  const rewrite = order.status === "completed" && auto?.result ? await getReportRewrite(order.id) : null;
  // A paid report with pasted text and no automatic report yet (an order from before reports became automatic) starts one now.
  const waitingStatus = ["paid", "queued", "screening"].includes(order.status);
  const autoRunning = waitingStatus && (auto ? auto.status === "running" : screeningOrder && Boolean(order.source_text));
  const canStartRewrite = rewrite && !rewrite.saved;
  const [reportEstimateMs, refinementEstimateMs, rewriteBalance] = await Promise.all([
    autoRunning ? estimateReportPlayback(order.source_text ?? "") : 0,
    canStartRewrite && auto?.result ? estimateRefinementPlayback(auto.result) : 0,
    canStartRewrite ? getCreditBalance(viewer.id) : 0,
  ]);
  const canSkip = canSkipAnimations(viewer);
  // Writing Refinement is free for an admin. Existing suggestions can be opened without a new estimate.
  const rewriteOffer = rewrite && auto?.result ? {
    credits: canStartRewrite && viewer?.profile.role === "admin" ? 0 : rewriteCredits(order, auto.result),
    balance: rewriteBalance,
    estimateMs: refinementEstimateMs,
  } : null;
  const inProgress = ACTIVE_STATUSES.includes(order.status) && !autoRunning;
  const reference = paymentReference(order.id);
  const balance = unpaid ? await getCreditBalance(viewer.id) : 0;
  const shortfall = Math.max(0, toCredits(order.price) - balance);
  const suggestedUsd = Math.min(topUp.maxUsd, Math.max(topUp.minUsd, Math.ceil(shortfall / CREDITS_PER_USD)));
  // Pay just this order (Alipay): the exact price, no top-up, when credits don't cover the order. Credits on the account
  // are used first and Alipay pays only the rest. It pops up by itself straight after Get report.
  const enoughCredits = shortfall === 0;
  const eligible = unpaid && order.price > 0 ? directPayMethods() : [];
  const directMethod = !enoughCredits ? eligible.find(m => m.id === "alipay") : null;
  const cryptoMethod = eligible.find(m => m.id === "usdt_bep20");
  // The report starts as soon as the transaction number is sent, unless this account sent a fake one before
  // (then Alipay isn't offered).
  const payFirst = directMethod ? await payFirstFor(order.user_id) : "now";
  const direct = (payFirst !== "blocked" && directMethod) || cryptoMethod;
  const applied = enoughCredits ? 0 : balance;
  // Credits already taken for a payment that is being checked.
  const held = pendingClaim ? await creditsHeldFor(order.id) : 0;
  const autoOpenDirect = sp.created === "1" && !enoughCredits && !rejectedClaim;

  return (
    <>
      <Link href="/orders" className="app-back mb-5">
        <ArrowLeft className="size-3.5" aria-hidden /> <span className="link-line">Orders</span>
      </Link>
      <AppHeader
        eyebrow={<Badge tone={screeningOrder ? "info" : "progress"}>{auto || (screeningOrder && (order.source_text || !file)) ? "AI-writing risk report" : screeningOrder ? "Report · human-processed" : "Writing Refinement"}</Badge>}
        title={order.title}
        body={`${serviceLabels[order.service_type]} · Order #${shortId(order.id)} · ${formatDateTime(order.created_at)}`}
        actions={pendingClaim ? <Badge tone="warn" dot>Confirming payment</Badge> : <StatusBadge status={order.status} />}
      />

      {sp.checkout === "cancelled" && unpaid && (
        <div className="mb-5"><FormMessage tone="info">Checkout was cancelled. You haven&rsquo;t been charged. You can pay whenever you&rsquo;re ready.</FormMessage></div>
      )}
      {sp.created === "1" && unpaid && !pendingClaim && (
        <div className="mb-5"><FormMessage tone="success">Order created. Choose how to pay below; {screeningOrder ? "your report starts as soon as payment is confirmed." : "your order joins the queue as soon as payment is confirmed."}</FormMessage></div>
      )}

      <Card className="mb-5 p-5 sm:p-6">
        <OrderTimeline type={order.service_type} status={order.status} manual={screeningOrder && Boolean(file) && !auto} />
        {order.status !== "completed" && order.status !== "cancelled" && (
          <p className="mt-5 border-t border-[var(--line)] pt-4 text-[13px] text-fg-muted">
            {pendingClaim ? "You've reported a payment. We're checking it now." : statusMeta[order.status].customerHint}
          </p>
        )}
      </Card>

      {autoRunning && (
        <Card strong className="noise relative mb-5 overflow-hidden p-5 sm:p-7">
          <div aria-hidden className="pointer-events-none absolute -right-20 -top-24 size-72 rounded-full bg-accent/15 blur-3xl" />
          <AutoReportRunner orderId={order.id} text={order.source_text ?? ""} title={order.title} reference={`Order #${shortId(order.id)}`} estimateMs={reportEstimateMs} canSkip={canSkip} />
        </Card>
      )}
      {auto?.status === "failed" && (
        <div className="mb-5"><FormMessage>We couldn&rsquo;t finish this report. Your Billing history shows any returned credits. An external payment still under review is credited after it is verified.</FormMessage></div>
      )}
      {order.status === "completed" && auto?.result && (
        <AutoReportView title={order.title} finishedAt={formatDateTime(auto.updatedAt)} result={auto.result} rewrite={rewrite && rewriteOffer ? { orderId: order.id, saved: rewrite.saved, sourceText: order.source_text, canSkip, ...rewriteOffer } : undefined} />
      )}
      {expired && <div className="mb-5"><FormMessage tone="info">The 90-day period to view this report has ended. The order remains in your history.</FormMessage></div>}
      {order.status === "completed" && !expired && screeningOrder && !auto && screening && (
        <ScreeningReport order={order} file={file} result={screening} />
      )}
      {order.status === "completed" && !expired && !screeningOrder && refinement && (
        <RefinementResult orderId={order.id} original={order.source_text} revised={refinement.revised_text} notes={refinement.reviewer_notes} />
      )}

      {unpaid && freeChars > 0 && order.source_text && (
        <p className="mb-4 text-sm text-fg-muted">
          Daily allowance applied · {freeChars.toLocaleString("en-HK")} characters free · {(billableChars(order.source_text) - freeChars).toLocaleString("en-HK")} extra characters · {formatCredits(order.price)}
        </p>
      )}
      {unpaid && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
          {confirmingCard ? (
            <Card strong className="noise overflow-hidden p-5 sm:p-7">
              <WaitingAnimation
                title="Card payment received — confirming it"
                steps={["Waiting for Stripe's confirmation", screeningOrder ? "Starting your report" : "Adding your order to the queue"]}
                stepMs={2200}
                note="This usually takes a few seconds. The page updates by itself."
              />
              <AutoRefresh every={5_000} className="relative mt-5" />
              <p className="relative mt-4 text-center text-[12px] text-fg-subtle">
                Still waiting after a few minutes?{" "}
                <Link href={`/orders/${order.id}`} className="underline hover:text-fg">
                  Show payment options
                </Link>{" "}
                or contact support. Please don&rsquo;t pay twice.
              </p>
            </Card>
          ) : pendingClaim ? (
            <Card strong className="noise overflow-hidden p-5 sm:p-7">
              <div aria-hidden className="pointer-events-none absolute -left-20 -top-20 size-72 rounded-full bg-warn/10 blur-3xl" />
              <WaitingAnimation
                title="Payment submitted — we're confirming it"
                steps={[
                  `Checking our ${manualPayments[pendingClaim.method].label} account`,
                  `Matching reference ${reference}`,
                  screeningOrder ? "Your report starts once it's confirmed" : "Your order joins the queue once it's confirmed",
                ]}
                stepMs={2200}
                note="We check each payment by hand. You can leave this page open or come back later; it updates by itself."
              />
              <dl className="relative mx-auto mt-2 grid max-w-md gap-x-6 gap-y-3 rounded-xl border border-[var(--line)] bg-ink-900/40 p-4 text-[13px] sm:grid-cols-2">
                <div><dt className="text-fg-subtle">Method</dt><dd className="mt-0.5">{manualPayments[pendingClaim.method].label}</dd></div>
                <div>
                  <dt className="text-fg-subtle">Amount</dt>
                  <dd className="mt-0.5">
                    {orderAmountParts(pendingClaim.method, pendingClaim.amount).main}
                    <span className="block text-[12px] text-fg-subtle">{orderAmountParts(pendingClaim.method, pendingClaim.amount).sub}</span>
                    {held > 0 && <span className="block text-[12px] text-fg-subtle">+ {held} credit{held === 1 ? "" : "s"} from your balance</span>}
                  </dd>
                </div>
                <div className="min-w-0"><dt className="text-fg-subtle">Your reference</dt><dd className="mt-0.5 truncate">{pendingClaim.payer_reference}</dd></div>
                <div><dt className="text-fg-subtle">Submitted</dt><dd className="mt-0.5">{formatDateTime(pendingClaim.created_at)}</dd></div>
              </dl>
              <AutoRefresh every={10_000} className="relative mt-5" />
            </Card>
          ) : (
            <Card strong className="app-plain p-5 sm:p-7">
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div>
                  <h2 className="text-[15px] font-semibold">Payment</h2>
                  <p className="mt-1 text-[13px] text-fg-muted">{screeningOrder ? "Your report starts as soon as you pay." : "Your order joins the queue as soon as you pay."}</p>
                </div>
                <p className="text-right">
                  <span className="text-gradient text-3xl font-semibold tracking-tight">{formatCredits(order.price)}</span>
                  <span className="block font-mono text-[11.5px] text-fg-subtle">Order #{shortId(order.id)}</span>
                </p>
              </div>
              {rejectedClaim && (
                <div className="mt-5">
                  <FormMessage>
                    We couldn&rsquo;t match your {manualPayments[rejectedClaim.method].label} payment
                    {rejectedClaim.reviewed_at ? ` (checked ${formatDateTime(rejectedClaim.reviewed_at)})` : ""}.
                    {rejectedClaim.admin_note ? ` ${rejectedClaim.admin_note}` : " Please check the details and submit again, or contact support."}
                  </FormMessage>
                </div>
              )}
              {directMethod && payFirst === "blocked" && (
                <div className="mt-5">
                  <FormMessage tone="info">
                    {directMethod.label} payment isn&rsquo;t available for this account because an earlier transaction number couldn&rsquo;t be found. {cryptoMethod ? "You can pay with USDT or credits." : "Please pay with credits or contact support."}
                  </FormMessage>
                </div>
              )}
              {direct && (
                <div className="mt-6">
                  <DirectPay
                    orderId={order.id}
                    methodId={direct.id}
                    alternativeId={direct.id === "alipay" ? cryptoMethod?.id : undefined}
                    price={order.price - applied * 100}
                    useCredits={applied}
                    reference={reference}
                    report={screeningOrder}
                    primary={!enoughCredits}
                    autoOpen={autoOpenDirect}
                    startsNow={payFirst === "now"}
                  />
                  <p className="mt-6 flex items-center gap-3 text-[11.5px] uppercase tracking-[0.16em] text-fg-subtle">
                    <span aria-hidden className="h-px flex-1 bg-[var(--line)]" /> or pay with credits <span aria-hidden className="h-px flex-1 bg-[var(--line)]" />
                  </p>
                </div>
              )}
              <div className="mt-6">
                <CreditPayPanel
                  orderId={order.id}
                  price={toCredits(order.price)}
                  balance={balance}
                  suggestedUsd={suggestedUsd}
                  devPayments={devPaymentsEnabled()}
                  report={screeningOrder}
                />
              </div>
            </Card>
          )}
          <div className="space-y-5">
            <OrderDetails order={order} file={file} payments={payments} />
            {!pendingClaim && !confirmingCard && (
              <p className="flex gap-2 px-1 text-[12px] leading-relaxed text-fg-subtle">
                <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                {direct
                  ? applied > 0
                    ? "Your credits cover part of the price. Choose a payment method for the remainder."
                    : "Pay the exact price shown, or use credits from your balance."
                  : enoughCredits
                    ? "You have enough credits for this order: press Pay to start."
                    : "Orders are paid with credits. Top up on the Billing & Credits page, then come back to pay."}
              </p>
            )}
          </div>
        </div>
      )}

      {inProgress && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
          <Card strong className="noise overflow-hidden p-5 sm:p-7">
            <div aria-hidden className="pointer-events-none absolute -right-20 -top-24 size-72 rounded-full bg-accent/15 blur-3xl" />
            <WaitingAnimation
              title={screeningOrder ? "Your report is being prepared" : "Your refinement is in progress"}
              steps={
                screeningOrder
                  ? [
                      statusMeta[order.status].customerHint,
                      "Screening runs with repository storage off",
                      "Only values the screening returned are shown",
                      "The result appears on this page",
                    ]
                  : [
                      statusMeta[order.status].customerHint,
                      "Clarity, flow and style, in your own voice",
                      "Your meaning and citations are kept",
                      "The revision appears on this page",
                    ]
              }
              stepMs={2600}
              note="A person handles every order, so timing depends on the queue. You can close this page: the result appears here, and in Orders, as soon as it's released."
            />
            <AutoRefresh every={60_000} className="relative mt-2" />
          </Card>
          <OrderDetails order={order} file={file} payments={payments} />
        </div>
      )}

      {order.status === "cancelled" && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
          <Card strong className="p-5 sm:p-7">
            <h2 className="text-[15px] font-semibold">Order cancelled</h2>
            <p className="mt-1 text-[13px] text-fg-muted">
              {order.source_deleted_at ? "Your submitted text and files have been deleted." : order.source_cleanup_requested_at ? "Your submitted text has been cleared. File removal is queued and will retry automatically." : order.source_text || file ? "Your submitted work is still stored. Contact support if you want it deleted." : "Your order is closed. You can check your payment and refund history in Billing."}
            </p>
            <Link href="/reports/new" prefetch className={buttonClasses("primary", "lg", "mt-5")}>
              Get a new report
            </Link>
          </Card>
          <OrderDetails order={order} file={file} payments={payments} />
        </div>
      )}
    </>
  );
}
