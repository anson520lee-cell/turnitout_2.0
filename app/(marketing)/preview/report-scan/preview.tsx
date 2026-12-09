"use client";
import { useMemo, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Container } from "@/components/ui/section";
import { ReportScan } from "@/components/reports/scan/report-scan";
import { useDemoReportFeed } from "@/components/reports/scan/use-report-feed";
import { INTRO_MS, reportScanEndMs, scanPlan } from "@/lib/auto-report/scan-script";
import { demoResult, demoText } from "./demo";

type PreviewArrival = "early" | "near-end" | "overrun";

export function ReportScanPreview({ speed, skipIntro, arrival }: { speed: number; skipIntro: boolean; arrival: PreviewArrival }) {
  const [run, setRun] = useState(1);
  const [over, setOver] = useState(false);
  return (
    <div className="relative py-16 sm:py-24">
      <Container className="relative max-w-2xl">
        <Link href="/" className="inline-flex items-center gap-1.5 text-[12.5px] text-fg-subtle hover:text-fg">
          <ArrowLeft className="size-3.5" /> Back home
        </Link>
        <h1 className="mt-4 text-2xl font-semibold tracking-tight">Live report scan · design preview</h1>
        <p className="mt-2 text-[13.5px] text-fg-muted">
          Playback speed {speed.toLocaleString("en-US", { maximumFractionDigits: 2 })}×. {arrival === "early" ? "The sample report is ready after 24 seconds." : "The sample report simulates a slower review."}
        </p>
        <Card strong className="noise mt-6 p-5 sm:p-7">
          {over ? (
            <div className="text-center">
              <p className="text-[14px] text-fg-muted">The scan ended here; on a real order the full report opens now.</p>
              <Button className="mt-4" onClick={() => { setOver(false); setRun((r) => r + 1); }}>
                <Play className="size-4" /> Play again
              </Button>
            </div>
          ) : (
            <Demo key={run} speed={speed} skipIntro={skipIntro} arrival={arrival} onFinish={() => setOver(true)} />
          )}
        </Card>
      </Container>
    </div>
  );
}

function Demo({ speed, skipIntro, arrival, onFinish }: { speed: number; skipIntro: boolean; arrival: PreviewArrival; onFinish: () => void }) {
  const result = useMemo(() => demoResult(), []);
  const endMs = reportScanEndMs(scanPlan(demoText), skipIntro ? 0 : INTRO_MS);
  const responseMs = arrival === "overrun" ? (endMs + 30_000) / speed : arrival === "near-end" ? (endMs - 14_000) / speed : 24_000;
  const feed = useDemoReportFeed(result, responseMs);
  return <ReportScan text={demoText} feed={feed} title="Example: Urban transport essay" reference="Preview session" onFinish={onFinish} speed={speed} skipIntro={skipIntro} />;
}
