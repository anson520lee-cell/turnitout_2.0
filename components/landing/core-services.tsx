import { ArrowRight } from "lucide-react";
import { buttonClasses } from "@/components/ui/button";
import { Headline } from "@/components/ui/headline";
import { NavigationLink as Link } from "@/components/ui/navigation-link";
import { Container } from "@/components/ui/section";
import { freeReport } from "@/config/app";
import { reportFromLabel, reportRangeLabel } from "@/config/services";
import { sampleReport } from "@/lib/auto-report/sample";
import { ParagraphAtlas } from "./paragraph-atlas";
import styles from "./paragraph-atlas.module.css";

const heroButtonSize = "max-sm:h-11 max-sm:px-5 max-sm:text-[14px]";

export function CoreServices() {
  return (
    <section id="services" className={styles.section} aria-labelledby="service-heading">
      <Container>
        <div className={styles.spread}>
          <header className={styles.intro}>
            <p className={styles.kicker}>Our service</p>
            <Headline as="h1" id="service-heading" size="page" intro solid="AI-writing" outline="risk report." />
            <p className={styles.lede}>
              See where your writing might be misread. Explore the risk level of each paragraph,
              then open the sentence notes to see the reasoning.
            </p>
            <div className={styles.actions}>
              <Link href="/services/screening" className={buttonClasses("primary", "lg", heroButtonSize)}>
                Get report <ArrowRight className="size-4 transition-transform group-hover/btn:translate-x-0.5" aria-hidden />
              </Link>
              <Link href="/sample-report" className={buttonClasses("secondary", "lg", heroButtonSize)}>
                Sample report
              </Link>
            </div>
          </header>
          <ParagraphAtlas paragraphs={sampleReport.paragraphs.map(p => ({
            number: p.p, level: p.risk, sentenceLevels: p.sentences.map(s => s.risk),
            quote: (p.sentences.find(s => s.risk === p.risk) ?? p.sentences[0]).text,
          }))} />
        </div>
        <dl className={styles.facts}>
          <div><dt>Daily allowance</dt><dd>One free report</dd><small>Up to {freeReport.maxChars.toLocaleString("en-HK")} characters</small></div>
          <div><dt>Paid reports</dt><dd>{reportFromLabel}</dd><small>{reportRangeLabel}</small></div>
          <div><dt>Delivery</dt><dd>A few minutes</dd><small>Live scan and downloadable PDF</small></div>
        </dl>
      </Container>
    </section>
  );
}
