import { retention } from "@/config/app";

export function reportExpired(order: { completed_at: string | null; report_expired_at?: string | null }, now = Date.now()) {
  return Boolean(order.report_expired_at || (order.completed_at && Date.parse(order.completed_at) + retention.reportDays * 86_400_000 <= now));
}
