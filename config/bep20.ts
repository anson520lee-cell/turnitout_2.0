import { topUp, topUpAmountError } from "./pricing";

/** Public checkout details for USDT on BNB Smart Chain mainnet. */
export const bep20 = {
  method: "usdt_bep20",
  network: "BNB Smart Chain (BEP20)",
  recipient: "0x59E20E385F86FcdD0553EB708B2992969EAEf927",
  token: "0x55d398326f99059fF775485246999027B3197955",
  qr: "/payments/usdt-bep20.png",
} as const;

export const isBep20Hash = (value: string) => /^0x[0-9a-f]{64}$/i.test(value);
export const hashHint = "Enter the full BNB Smart Chain transaction hash (0x followed by 64 hex characters).";

export function bep20TopupError(usd: number): string | null {
  return topUpAmountError(usd, !(topUp.presetsOtherUsd as readonly number[]).includes(usd));
}

export function usdtAmount(usd: number): string {
  return usd.toLocaleString("en-US", { maximumFractionDigits: 2 }) + " USDT";
}
