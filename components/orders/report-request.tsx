"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight } from "lucide-react";
import { createScreeningTextOrder } from "@/app/actions/orders";
import { PasteDialog } from "@/components/ui/paste-dialog";
import { PaymentMethodStrip } from "./payment-methods";
import { ReportContents, ReportEstimate } from "./report-estimate";
import styles from "./report-desk.module.css";
import { billableChars, formatCredits, priceUsd, reportPrice, reportPricing } from "@/config/pricing";
import { formatMoney } from "@/config/payments";
import { reportFromLabel, reportLimitsLabel, reportRangeLabel, reportRateLabel, reportService } from "@/config/services";
import { reportCharError } from "@/lib/orders/limits";
import { cn } from "@/lib/utils";
import { track } from "@/lib/analytics";

/**
 * /services/screening: explains the report and opens the paste dialog. On
 * Enter the server creates the order and we go to its payment page while
 * the dialog keeps showing "please wait".
 */
export function ReportRequest({ preview = false, showCrypto = true }: { preview?: boolean; showCrypto?: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);

  return (
    <>
      <div className={styles.tools}>
        <ReportEstimate onStart={() => {
          track("screening_service_clicked", { from: "request_page" });
          setOpen(true);
        }} />
        <ReportContents />
      </div>
      <footer className={styles.flow}>
        <ol aria-label="How to order">
          <li>Paste your text</li><li><ArrowRight size={13} aria-hidden /> Confirm payment</li><li><ArrowRight size={13} aria-hidden /> Open your report</li>
        </ol>
        <PaymentMethodStrip showCrypto={showCrypto} />
      </footer>

      <PasteDialog
        open={open}
        onClose={() => setOpen(false)}
        title="Paste your text for the report"
        description={`${reportRateLabel} · ${reportLimitsLabel.toLowerCase()} · ${reportRangeLabel}. Next, pay this report's exact price with Alipay or BEP20 USDT, or use credits.`}
        placeholder="Paste the full text you want a report on. Press Enter when you're done."
        submitLabel="Create report request"
        validate={(text) => reportCharError(billableChars(text))}
        meta={(text) => {
          const chars = billableChars(text);
          const inRange = chars >= reportPricing.minChars && chars <= reportPricing.maxChars;
          return (
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className={cn(chars > 0 && !inRange ? "text-warn" : chars > 0 ? "text-ok" : undefined)}>
                {chars.toLocaleString("en-HK")} characters
              </span>
              <span>·</span>
              <span className="text-fg">
                {chars > 0 ? `${formatCredits(reportPrice(chars))} (${formatMoney("US$", priceUsd(reportPrice(chars)))})` : reportFromLabel}
              </span>
              <span>·</span>
              <span>{reportRangeLabel}</span>
            </span>
          );
        }}
        footnote={<>By pressing Enter you confirm that you wrote this text or are otherwise authorised to submit it.</>}
        onSubmit={async (text) => {
          if (preview) return { ok: false, message: "Preview only. No report order was created." };
          const res = await createScreeningTextOrder({ text });
          if (!res.ok) return res;
          track("order_created", { service: reportService });
          router.push(`/orders/${res.orderId}?created=1`);
          return { ok: true };
        }}
        waitingTitle="Creating your report request…"
        waitingSteps={["Counting characters", "Checking the length", "Creating your order", "Preparing payment options"]}
        waitingNote="Please wait and keep this window open. You'll be taken to payment in a moment."
      />
    </>
  );
}
