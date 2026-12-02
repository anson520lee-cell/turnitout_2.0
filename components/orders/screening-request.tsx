import { ArrowUpRight } from "lucide-react";
import { buttonClasses } from "@/components/ui/button";
import { NavigationLink as Link } from "@/components/ui/navigation-link";
import { DailyReportCard, type DailyReportStatus } from "@/components/orders/daily-report-card";
import { ReportRequest } from "@/components/orders/report-request";
import { acceptsNewCryptoPayments } from "@/lib/payments/nowpayments";
import styles from "./report-desk.module.css";

export function ScreeningRequest({ status, preview }: { status: DailyReportStatus; preview?: boolean }) {
  return (
    <div className={styles.desk}>
      <header className={styles.pageHead}>
        <div>
          <p className={styles.eyebrow}>AI-writing risk report</p>
          <h1>New report</h1>
          <p>Use your daily allowance or check the price of a paid report.</p>
        </div>
        <Link href="/sample-report" className={buttonClasses("secondary", "md", "min-h-11 shrink-0")}>
          See a sample report <ArrowUpRight size={15} aria-hidden />
        </Link>
      </header>
      <DailyReportCard status={status} paidHref="#paid-report" preview={preview} pass />
      <ReportRequest preview={preview} showCrypto={acceptsNewCryptoPayments()} />
    </div>
  );
}
