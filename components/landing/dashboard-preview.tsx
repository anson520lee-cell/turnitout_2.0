import { Container, SectionHeading } from "@/components/ui/section";
import { OrderConsole } from "./order-console";
import styles from "./order-console.module.css";

export function DashboardPreview() {
  return (
    <section id="dashboard-preview" aria-label="Your dashboard" className={styles.section}>
      <Container>
        <SectionHeading align="center" eyebrow="Your dashboard" title="Every order" outline="in one place." />
        <OrderConsole />
        <p className="mt-6 text-center text-[12px] text-fg-subtle">Illustration with example data.</p>
      </Container>
    </section>
  );
}
