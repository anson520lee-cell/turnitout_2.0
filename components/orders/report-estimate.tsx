"use client";

import { useId, useState, type CSSProperties } from "react";
import { ArrowRight, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatMoney } from "@/config/payments";
import { formatCredits, priceUsd, reportPrice, reportPricing } from "@/config/pricing";
import { reportCycleLabel, reportMinimumLabel, reportRateLabel } from "@/config/services";
import styles from "./report-desk.module.css";

export function ReportEstimate({ onStart }: { onStart: () => void }) {
  const rangeId = useId();
  const [characters, setCharacters] = useState<number>(reportPricing.minChars);
  const price = reportPrice(characters);
  const pct = (characters - reportPricing.minChars) / (reportPricing.maxChars - reportPricing.minChars) * 100;
  return <section id="paid-report" className={styles.calculator} aria-label="Paid report estimate">
    <div className={styles.calcHeading}>
      <div><p className={styles.eyebrow}>Paid report</p><h2>Price by length</h2></div>
      <span className={styles.paperMark} aria-hidden><i /><i /><i /></span>
    </div>
    <div className={styles.meter}>
      <div className={styles.quantity}>
        <label htmlFor={rangeId}>Text length</label>
        <div><output htmlFor={rangeId}>{characters.toLocaleString("en-HK")}</output><span>characters</span></div>
      </div>
      <div className={styles.trackSlot} style={{ "--position": `${pct}%` } as CSSProperties}>
        <div className={styles.trackArt} aria-hidden>
          <i className={styles.ticks} /><i className={styles.railFill} />
          <i className={styles.carriage}><b /><b /><b /></i>
        </div>
        <input id={rangeId} type="range" min={reportPricing.minChars} max={reportPricing.maxChars} step={500}
          value={characters} aria-valuetext={`${characters.toLocaleString("en-HK")} characters, ${formatCredits(price)}`}
          onChange={e => setCharacters(e.currentTarget.valueAsNumber)} />
      </div>
      <div className={styles.ends} aria-hidden><span>{reportPricing.minChars}</span><span>{reportPricing.maxChars.toLocaleString("en-HK")}</span></div>
    </div>
    <div className={styles.estimate}>
      <div aria-live="polite" aria-atomic="true">
        <span className={styles.eyebrow}>Estimated cost</span>
        <p><strong key={price}>{formatCredits(price)}</strong><span>{formatMoney("US$", priceUsd(price))}</span></p>
      </div>
      <Button type="button" className="min-h-11 shrink-0" onClick={onStart}>
        Get report <ArrowRight size={16} aria-hidden />
      </Button>
    </div>
    <details className={styles.pricingNote}>
      <summary>How pricing works <Plus size={14} aria-hidden /></summary>
      <p>{reportRateLabel}. {reportMinimumLabel}. {reportCycleLabel}. Your pasted text sets the final price.</p>
    </details>
  </section>;
}

const contents = [
  { title: "Risk overview", body: "See the overall AI-writing risk level and how many sentences were flagged." },
  { title: "Paragraph map", body: "Find the paragraphs with the highest risk and jump straight to their sentences." },
  { title: "Sentence notes", body: "Read the reasons behind flagged sentences, with a question to guide your review." },
  { title: "Grammar and PDF", body: "Locate grammar issues in the text and download a PDF of the complete report." },
];

export function ReportContents() {
  const [expanded, setExpanded] = useState<number | null>(0);
  const id = useId();
  return <section className={styles.contents} aria-label="Report contents">
    <h2>Inside your report</h2>
    <div className={styles.leaves}>
      {contents.map((item, index) => {
        const open = expanded === index;
        return <div className={styles.leaf} key={item.title} data-open={open || undefined}>
          <h3><button type="button" aria-expanded={open} aria-controls={id}
            onClick={() => setExpanded(open ? null : index)}>{item.title}<Plus size={15} aria-hidden /></button></h3>
        </div>;
      })}
    </div>
    <div id={id} className={styles.contentsDetail} aria-live="polite" aria-atomic="true">
      {contents.map((item, index) => <p key={item.title} aria-hidden={expanded !== index}>{item.body}</p>)}
    </div>
  </section>;
}
