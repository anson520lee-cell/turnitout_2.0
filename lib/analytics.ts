/**
 * Cookieless browser analytics. Cloudflare records only known routes and event values.
 */
import { track as send } from "@vercel/analytics";
import type { AnalyticsEvent } from "./analytics-events";

type Props = Record<string, string | number | boolean | null>;

export function track(event: AnalyticsEvent, props: Props = {}): void {
  if (typeof window === "undefined") return;
  if (process.env.NODE_ENV !== "production") {
    console.debug("[analytics]", event, props);
  }
  try {
    if (process.env.NEXT_PUBLIC_APP_HOST === "cloudflare") {
      const { service, method, from, guest, coin } = props;
      void fetch("/api/analytics", {
        method: "POST", keepalive: true, credentials: "omit",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: event, path: window.location.pathname, service, method, from, guest, coin }),
      }).catch(() => {});
    } else if (event !== "page_view") {
      send(event, props);
    }
  } catch {
    // analytics must never break the page
  }
}
