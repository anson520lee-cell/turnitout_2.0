"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, Wallet } from "lucide-react";
import { createFreeReportOrder, createScreeningTextOrder } from "@/app/actions/orders";
import { buttonClasses } from "@/components/ui/button";
import { PasteDialog } from "@/components/ui/paste-dialog";
import { billableChars, formatCredits, reportPrice, toCredits } from "@/config/pricing";
import { reportRangeLabel, reportService } from "@/config/services";
import { track } from "@/lib/analytics";
import { reportCharError } from "@/lib/orders/limits";
import styles from "./credit-capacity.module.css";

const number = (value: number) => value.toLocaleString("en-HK");
const creditCount = (value: number) => `${number(value)} ${value === 1 ? "credit" : "credits"}`;

function DraftQuote({ text, credits, allowance }: { text: string; credits: number; allowance: number }) {
  const chars = billableChars(text);
  if (!chars) return <>{reportRangeLabel}</>;
  if (reportCharError(chars)) return <span className="text-warn">{number(chars)} characters · {reportRangeLabel}</span>;

  const price = reportPrice(chars, allowance);
  const left = credits - toCredits(price);
  return (
    <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <span>{number(chars)} characters</span>
      <strong key={price} className={styles.price}>{formatCredits(price)}</strong>
      {left < 0 ? (
        <span className="text-warn">Short by {creditCount(-left)}</span>
      ) : (
        <span className="text-ok">{creditCount(left)} left</span>
      )}
    </span>
  );
}

/** The quote is indicative. The server checks the allowance and prices the order again on submission. */
export function CreditCapacity({ credits, capacity, allowance, preview }: {
  credits: number;
  capacity: number;
  allowance: number;
  preview: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const costAtLimit = toCredits(reportPrice(capacity, allowance));

  async function startDraft(text: string) {
    if (preview) return { ok: false as const, message: "Preview only. No report order was created." };
    const free = billableChars(text) <= allowance;
    const result = free
      ? await createFreeReportOrder({ text, entry: "dashboard_credits" })
      : await createScreeningTextOrder({ text, useDailyAllowance: allowance > 0, entry: "dashboard_credits" });
    if (!result.ok) return result;
    track("order_created", { service: free ? "daily_free_report" : reportService, from: "dashboard_credits" });
    router.push(`/orders/${result.orderId}${free ? "" : "?created=1"}`);
    return result;
  }

  return (
    <>
      <button
        type="button"
        data-press
        data-tilt
        aria-haspopup="dialog"
        className={styles.card}
        onClick={() => {
          track("screening_service_clicked", { from: "dashboard_credits" });
          setOpen(true);
        }}
      >
        <span className={styles.balance}><Wallet size={15} strokeWidth={1.6} aria-hidden />{creditCount(credits)} available</span>
        <span className={styles.limit}><span className="whitespace-nowrap">Up to <strong>{number(capacity)}</strong></span> characters</span>
        <span className={styles.note}>
          {costAtLimit < credits ? `${creditCount(costAtLimit)} at this length` : "One report"}
          {allowance ? `, including today’s ${number(allowance)} free characters.` : " using your available credits."}
        </span>
        <span className={buttonClasses("primary", "sm", "mt-4 px-4 sm:h-10")}>
          Check a new draft <ArrowRight className={styles.arrow} size={15} aria-hidden />
        </span>
        <span className={styles.art} aria-hidden>
          <span className={styles.stack}>
            <span className={styles.sheet}>
              <span className={styles.lines} />
              <span className={styles.scan} />
            </span>
          </span>
        </span>
      </button>
      <PasteDialog
        open={open}
        onClose={() => setOpen(false)}
        title="Check a new draft"
        description={`${creditCount(credits)} available. ${allowance ? `Submitting uses today’s free report for the first ${number(allowance)} characters. ` : ""}You’ll confirm any payment in the next step.`}
        placeholder="Paste your draft here or load a file below."
        submitLabel="Continue"
        validate={text => reportCharError(billableChars(text))}
        meta={text => <DraftQuote text={text} credits={credits} allowance={allowance} />}
        footnote="By continuing you confirm that you wrote this text or are otherwise authorised to submit it."
        onSubmit={startDraft}
        waitingTitle="Preparing your report…"
        waitingSteps={["Counting characters", "Checking your allowance", "Creating your order"]}
        waitingNote="Keep this window open while we prepare your order."
      />
    </>
  );
}
