import type { Metadata } from "next";
import { NavigationLink as Link } from "@/components/ui/navigation-link";
import { CoreServices } from "@/components/landing/core-services";
import { Container } from "@/components/ui/section";
import { ArrowUpRight, Plus } from "lucide-react";
import styles from "@/components/landing/paragraph-atlas.module.css";

export const metadata: Metadata = {
  title: "Services",
  description: "Automatic AI-writing risk reports on your own text, with one free every day.",
  alternates: { canonical: "/services" },
};

export default function ServicesPage() {
  return (
    <>
      <CoreServices />
      <Container className="pb-24">
        <section className={styles.refinement} aria-label="Writing Refinement">
          <div><p className={styles.kicker}>Optional add-on</p><h2>Writing Refinement</h2></div>
          <div className={styles.refineBody}>
            <p>After your report, review suggested changes to the sentences it flagged.</p>
            <details>
              <summary>How refinement works <Plus size={15} aria-hidden /></summary>
              <p>
              After a report is finished, you can ask for a rewrite of each flagged sentence, made to bring the AI score down: the result is re-checked by the same detector and what still reads as AI is rewritten again. To get the score down a suggestion may change what a sentence says; numbers, names, quotations and citations are never changed, and you choose which suggestions to use. It costs three times the price of the report with credits reserved while the suggestions are written and returned if none are delivered. It does not guarantee any result in any checker.
            </p>
            </details>
            <div className={styles.refineLinks}>
              <Link href="/sample-report">See an example <ArrowUpRight size={13} /></Link>
              <Link href="/pricing">Pricing <ArrowUpRight size={13} /></Link>
            </div>
          </div>
        </section>
      </Container>
    </>
  );
}
