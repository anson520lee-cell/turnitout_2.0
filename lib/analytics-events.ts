export const analyticsEvents = [
  "page_view", "signup_completed", "login_completed", "daily_report_clicked", "screening_service_clicked",
  "refinement_service_clicked", "order_created", "checkout_started", "credits_pay_clicked", "topup_claim_submitted",
  "topup_checkout_started", "crypto_payment_started", "payment_claim_submitted", "direct_pay_opened", "direct_pay_submitted",
  "payment_completed", "report_opened", "report_downloaded", "rewrite_requested", "rewrite_copied", "rewrite_checked",
] as const;

export type AnalyticsEvent = (typeof analyticsEvents)[number];

const names = new Set<string>(analyticsEvents);
const publicPaths = new Set([
  "/", "/about", "/academic-integrity", "/faq", "/how-it-works", "/pricing", "/privacy", "/refunds", "/sample-report",
  "/services", "/services/screening", "/terms", "/login", "/signup", "/forgot-password", "/reset-password",
  "/dashboard", "/orders", "/reports/new", "/billing", "/settings", "/admin",
]);
const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const orderPath = new RegExp(`^/(?:admin/)?orders/${uuid}$`, "i");
const cryptoPath = new RegExp(`^/billing/crypto/${uuid}$`, "i");
const adminPath = /^\/admin\/(activity|analytics|chunking|crypto|eval|orders|prompt|settings|submissions|users)$/;

function pathGroup(path: unknown): string {
  if (typeof path !== "string") return "";
  if (publicPaths.has(path) || adminPath.test(path)) return path;
  if (orderPath.test(path)) return path.startsWith("/admin/") ? "/admin/orders/:id" : "/orders/:id";
  if (cryptoPath.test(path)) return "/billing/crypto/:id";
  return "";
}

function permitted(value: unknown, values: string[]): string {
  return typeof value === "string" && values.includes(value) ? value : "";
}

export function analyticsPoint(input: unknown) {
  if (!input || typeof input !== "object") return null;
  const event = input as Record<string, unknown>;
  if (typeof event.name !== "string" || !names.has(event.name)) return null;
  const path = pathGroup(event.path);
  if (!path) return null;

  return {
    indexes: [event.name],
    blobs: [event.name, path,
      permitted(event.service, ["combined_screening", "daily_free_report"]),
      permitted(event.method, ["alipay", "paypal", "payme", "bank_transfer", "usdt", "usdc", "bitcoin", "usdt_bep20"]),
      permitted(event.from, ["request_page", "free_length_choice", "dashboard_credits"]),
      typeof event.guest === "boolean" ? String(event.guest) : "",
      permitted(event.coin, ["btc", "usdttrc20", "usdtsol", "usdcerc20", "usdcbase"]),
    ],
  };
}
