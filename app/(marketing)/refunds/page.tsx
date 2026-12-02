import type { Metadata } from "next";
import { NavigationLink as Link } from "@/components/ui/navigation-link";
import { PageHeader } from "@/components/layout/page-header";
import { ProseDoc } from "@/components/layout/prose-doc";
import { brand } from "@/config/app";
import { CREDITS_PER_USD } from "@/config/pricing";

export const metadata: Metadata = {
  title: "Refunds",
  description: "How credits, top-ups and refunds work at 0%, including crypto, PayPal and Alipay payments.",
  alternates: { canonical: "/refunds" },
};

// Draft policy written for the owner to review. Have it checked before launch.
export default function RefundsPage() {
  return (
    <>
      <PageHeader eyebrow="Refunds" title="Credits, payments" outline="and refunds." />
      <ProseDoc>
        <h2>1. Credits</h2>
        <p>
          Services are paid for with credits. You buy credits in US dollars ({CREDITS_PER_USD} credits = US$1) using the payment methods shown on the Billing &amp; Credits page.
          Credits do not expire and are tied to your account. You can also pay for one order
          directly by Alipay or BEP20 USDT, at that order&rsquo;s exact price, without buying credits.
        </p>

        <h2>2. If we can&rsquo;t deliver</h2>
        <p>
          If we cannot complete a paid report (for example, the document can&rsquo;t be processed),
          the credits for that order go back to your balance in full (an order paid directly by Alipay or BEP20 USDT gets the credits its
          price was worth). For reports this happens automatically. You can also ask for them as a refund of the top-up (see 4).
        </p>

        <h2>3. Orders that were delivered</h2>
        <p>
          A delivered report is not refunded because another tool, or another run of the same text, rates it differently. A
          new report after you revise your text is a new order. If a
          delivered order is clearly wrong because of our mistake (wrong document, missing pages), tell us and we will redo it or
          return the credits.
        </p>

        <h2>4. Refunding unused credits</h2>
        <ul>
          <li>Within 14 days of a top-up, credits from it that you have not spent can be refunded.</li>
          <li>PayPal refunds go back to the PayPal account that paid. Alipay refunds go back to the Alipay account that paid, in Hong Kong dollars at the amount you sent.</li>
          <li>
            Crypto refunds are sent in the same coin to an address you give us, on the same network, less the network fee. The
            amount is the US dollar value you paid, not the coin&rsquo;s later price.
          </li>
          <li>Bonus credits added to larger top-ups (for example +5% on US$20 or more) are not refundable as money. A refund is for the US dollars you paid, so when a top-up with a bonus is partly unspent, we first use up the bonus credits.</li>
          <li>Credits added by a promotion or referral are not refundable as money.</li>
        </ul>

        <h2>5. Payment problems</h2>
        <ul>
          <li>
            <strong>Wrong network or coin.</strong> Coins sent on a network or token we don&rsquo;t list can&rsquo;t be credited
            and usually can&rsquo;t be recovered. Always use the network shown on the payment page.
          </li>
          <li>
            <strong>Wrong amount.</strong> If you sent less than the amount shown, we credit what arrived or ask you to send the
            difference; if you sent more, we credit the extra.
          </li>
          <li>
            <strong>Payment not showing.</strong> Direct BEP20 USDT payments are checked against the chain and your receipt. Provider-processed crypto payments are usually confirmed automatically within minutes (Bitcoin can take longer while the network
            confirms it); PayPal and Alipay payments are checked by hand. If nothing has happened after a working day, contact us with your reference.
          </li>
        </ul>

        <h2>6. How to ask</h2>
        <p>
          Email <a href={`mailto:${brand.supportEmail}`}>{brand.supportEmail}</a> from the address on your account, with the top-up
          or order reference (shown on your <Link href="/billing">Billing &amp; Credits</Link> page). We reply within two working
          days.
        </p>
      </ProseDoc>
    </>
  );
}
