import assert from "node:assert/strict";
import { test } from "node:test";
import { analyticsPoint } from "../lib/analytics-events";

test("analytics groups report pages and keeps only known event properties", () => {
  const point = analyticsPoint({
    name: "report_downloaded", path: "/orders/1a6f3cf9-ef1a-4dab-9ea1-ddc43f3fd382", method: "alipay",
    guest: false, from: "personal note", document: "private text",
  });
  assert.deepEqual(point, { indexes: ["report_downloaded"], blobs: ["report_downloaded", "/orders/:id", "", "alipay", "", "false", ""] });
});

test("dashboard credit attribution excludes balances and draft text", () => {
  const point = analyticsPoint({
    name: "order_created", path: "/dashboard", service: "combined_screening", from: "dashboard_credits",
    credits: 8, text: "private draft",
  });
  assert.deepEqual(point?.blobs, ["order_created", "/dashboard", "combined_screening", "", "dashboard_credits", "", ""]);
});

test("analytics rejects unknown events, query strings and private path segments", () => {
  assert.equal(analyticsPoint({ name: "unexpected", path: "/" }), null);
  assert.equal(analyticsPoint({ name: "page_view", path: "/login?email=reader@example.com" }), null);
  assert.equal(analyticsPoint({ name: "page_view", path: "/orders/unrecognised" }), null);
});
