import { REPORT_SCAN_SPEED } from "@/lib/auto-report/scan-script";
import { ReportScanPreview } from "./preview";

/**
 * Design preview of the live report scan, with a made-up essay and made-up
 * ratings. Not part of the product and not linked from navigation.
 * ?speed=1 restores the original pace, ?skip=1 skips the opening sequence, ?late=1 returns
 * near the scheduled end, and ?late=overrun demonstrates a longer delay.
 */
export default async function ReportScanPreviewPage({ searchParams }: PageProps<"/preview/report-scan">) {
  const sp = await searchParams;
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const speed = Math.min(20, Math.max(0.25, Number(one(sp.speed)) || REPORT_SCAN_SPEED));
  const late = one(sp.late);
  const arrival = late === "overrun" ? "overrun" : late === "1" ? "near-end" : "early";
  return <ReportScanPreview speed={speed} skipIntro={one(sp.skip) === "1"} arrival={arrival} />;
}
