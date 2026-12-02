import { Bitcoin, CircleDollarSign, Coins, CreditCard, Landmark, Smartphone, Wallet, type LucideIcon } from "lucide-react";
import { enabledManualPayments, isCryptoMethod, type ManualPaymentMethod } from "@/config/payments";
import { bep20 } from "@/config/bep20";
import { cn } from "@/lib/utils";

/** Generic icons only: no payment-brand logos. */
export const methodIcons: Record<ManualPaymentMethod | "card", LucideIcon> = {
  alipay: Wallet,
  payme: Smartphone,
  paypal: Wallet,
  bank_transfer: Landmark,
  usdt: CircleDollarSign,
  usdt_bep20: CircleDollarSign,
  usdc: Coins,
  bitcoin: Bitcoin,
  card: CreditCard,
};

/** "Pay with  [USDT] [USDC] [BTC] [PayPal] [Alipay]" chips: the crypto coins plus every hand-confirmed method that is switched on. */
export function PaymentMethodStrip({ className, showCrypto = true }: { className?: string; showCrypto?: boolean }) {
  const crypto = [
    { label: "USDT", Icon: methodIcons.usdt },
    { label: "USDC", Icon: methodIcons.usdc },
    { label: "BTC", Icon: methodIcons.bitcoin },
  ];
  const methods = [
    ...(showCrypto ? crypto : []),
    ...enabledManualPayments()
      .filter(m => m.id === bep20.method || !isCryptoMethod(m.id))
      .map((m) => ({ label: m.id === bep20.method ? "Crypto · USDT (BEP20)" : m.label, Icon: methodIcons[m.id] })),
  ];
  return (
    <div className={cn("flex flex-wrap items-center gap-2 text-[12px] text-fg-subtle", className)}>
      <span className="mr-1">Pay with</span>
      {methods.map(({ label, Icon }) => (
        <span key={label} className="inline-flex items-center gap-1.5 rounded-full border border-[var(--line)] bg-white/[0.03] px-2.5 py-1 text-fg-muted">
          <Icon className="size-3.5" aria-hidden /> {label}
        </span>
      ))}
    </div>
  );
}
