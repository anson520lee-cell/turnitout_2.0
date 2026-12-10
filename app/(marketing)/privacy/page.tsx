import type { Metadata } from "next";
import { PageHeader } from "@/components/layout/page-header";
import { ProseDoc } from "@/components/layout/prose-doc";
import { brand, retention, uploads } from "@/config/app";
import { retentionSentence } from "@/config/privacy-copy";
import { writingModelProvider } from "@/lib/writing-model";

export const metadata: Metadata = {
  title: "Privacy",
  description: "How 0% handles your account, your writing and your documents: what we keep, for how long, and who can see it.",
  alternates: { canonical: "/privacy" },
};

// Foundation text. Have it reviewed against the PDPO (Cap. 486) before launch.
export default function PrivacyPage() {
  const provider = writingModelProvider();
  return (
    <>
      <PageHeader eyebrow="Privacy" title="Privacy" outline="policy." body="How we handle your account, your writing and your documents." />
      <ProseDoc>
        <p><strong>Operator:</strong> {brand.operator}, {brand.jurisdiction}. Contact: <a href={`mailto:${brand.supportEmail}`}>{brand.supportEmail}</a>.</p>
        <h2>What we collect</h2>
        <ul>
          <li><strong>Account:</strong> email address, optional display name, sign-in records.</li>
          <li><strong>Earlier free scans:</strong> the free scan has been withdrawn. Scan records made before then hold only scores and a risk level, never the text you pasted. You can delete them from Settings.</li>
          <li><strong>Orders:</strong> the document or text you submit, its title, any notes, the service chosen, and the result we deliver.</li>
          <li><strong>Payments:</strong> for direct BEP20 USDT payments we record the transaction hash and match your receipt before confirming. You can submit a PayPal or Alipay top-up and spend credits on orders. We keep your credit balance and transaction history, and for each crypto payment the coin, network, amount, deposit address, transaction status and the payment ID, so we can match your payment. For a PayPal or Alipay top-up we keep the transaction ID you give us so staff can confirm it by hand. We never ask for or store your wallet keys or seed phrase.</li>
          <li><strong>Daily free report:</strong> to stop one person making many accounts we keep a salted one-way hash of your IP address (never the address itself) and a count for the day. Daily cleanup removes expired counters and network hashes created under the current policy. Earlier records can be removed on request.</li>
        </ul>
        <h2>How documents are handled</h2>
        <ul>
          <li>Files are stored in private storage. There are no public links to them.</li>
          <li>Access is limited to you and authorised staff, enforced by database access rules, and opened through signed links that expire after {uploads.signedUrlTtl} seconds.</li>
          <li>To generate a report, {provider} reviews your text section by section. {provider} also processes the relevant text when you request Writing Refinement. Your text is not sent to Turnitin or added to any paper repository. We keep the individual section responses until the report is complete.</li>
          <li>We do not put document contents in analytics or logs.</li>
          <li>We use your submitted work to provide the services you order. You can request deletion using the contact details below.</li>
          <li>We record order status changes, staff access to submitted text, and each file download link issued by the site.</li>
        </ul>
        <h2>Retention</h2>
        <ul>
          <li>{retentionSentence.source}</li>
          <li>Orders left unpaid for {retention.unpaidOrderDays} days with no recorded payment are cancelled. Cancellation clears their submitted text and queues uploaded files for removal. Failed file removals are retried. This also applies when you cancel an unpaid order yourself.</li>
          <li>{retentionSentence.reports} Access ends after 90 days. Earlier records already overdue when the policy took effect are preserved in storage and can be removed on request. A report can reproduce the submitted writing from its sentence breakdown. The order itself, with its date and price, remains in your history until you ask us to delete it.</li>
          <li>Settings lets you clear results from the retired free scan. To delete an order, its submitted writing, a current report or your whole account, contact support.</li>
        </ul>
        <h2>Third parties</h2>
        <ul>
          <li><strong>Supabase:</strong> authentication, database and file storage.</li>
          <li><strong>NOWPayments:</strong> processes earlier crypto payments and any new payments explicitly offered through its checkout.</li>
          <li><strong>Resend:</strong> delivers staff notifications that can include account email, order references and payment details.</li>
          <li><strong>{provider}:</strong> processes text for reports and Writing Refinement.</li>
          <li><strong>Hosting provider:</strong> serves the website.</li>
        </ul>
        <h2>Your rights</h2>
        <p>You can request access to, correction of, or deletion of your personal data by emailing <a href={`mailto:${brand.supportEmail}`}>{brand.supportEmail}</a>.</p>
      </ProseDoc>
    </>
  );
}
