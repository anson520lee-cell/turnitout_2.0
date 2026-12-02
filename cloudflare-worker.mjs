import nextWorker from "./.open-next/worker.js";
import { analyticsPoint } from "./lib/analytics-events.ts";

export default {
  ...nextWorker,
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== "/api/analytics") return nextWorker.fetch(request, env, ctx);
    if (request.method !== "POST" || request.headers.get("Origin") !== url.origin) return new Response(null, { status: 404 });
    const length = Number(request.headers.get("Content-Length"));
    if (!Number.isInteger(length) || length < 1 || length > 1024) return new Response(null, { status: 400 });
    const point = analyticsPoint(await request.json().catch(() => null));
    if (!point) return new Response(null, { status: 400 });
    if (!env.SITE_ANALYTICS) return new Response(null, { status: 503 });
    env.SITE_ANALYTICS.writeDataPoint(point);
    return new Response(null, { status: 204 });
  },
  async scheduled(_controller, env, ctx) {
    if (!env.CRON_SECRET) return;

    const request = new Request(
      new URL("/api/cron/retention", env.NEXT_PUBLIC_APP_URL),
      { headers: { Authorization: "Bearer " + env.CRON_SECRET } },
    );
    const response = await nextWorker.fetch(request, env, ctx);
    if (!response.ok) {
      throw new Error("Retention job failed with status " + response.status);
    }
  },
};
