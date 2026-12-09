import { test } from "node:test";
import assert from "node:assert/strict";
import { adaptivePlayback } from "../lib/auto-report/playback";
import { approximatePromptTokens, estimateModelWorkMs } from "../lib/auto-report/model-latency";

test("animation keeps advancing below completion through a slow or retried model call", () => {
  const estimate = 30_000;
  let previous = 0;
  for (const elapsed of [500, 20_000, estimate, 60_000, 140_000, 600_000]) {
    const frame = adaptivePlayback(elapsed, estimate, null);
    assert.ok(frame.fraction > previous);
    assert.ok(frame.fraction < 1);
    assert.equal(frame.finishAtMs, null);
    previous = frame.fraction;
  }
});

test("an early or late result releases the last stretch without jumping the progress", () => {
  const estimate = 30_000;
  for (const readyAt of [0, 5_000, estimate, 150_000]) {
    const before = adaptivePlayback(readyAt, estimate, null);
    const first = adaptivePlayback(readyAt, estimate, readyAt);
    const finishAt = first.finishAtMs!;
    assert.equal(before.fraction, first.fraction);
    assert.ok(finishAt - readyAt >= 1_800 && finishAt - readyAt <= 6_000);
    assert.ok(adaptivePlayback(finishAt - 1, estimate, readyAt).fraction < 1);
    assert.equal(adaptivePlayback(finishAt, estimate, readyAt).fraction, 1);
    assert.equal(adaptivePlayback(readyAt - 1, estimate, readyAt).finishAtMs, null);
  }
  assert.ok(adaptivePlayback(5_000, estimate, 5_000).finishAtMs! < estimate);
});

test("latency forecasts match similar requests and count parallel work once per wave", () => {
  const short = Array.from({ length: 10 }, () => ({ prompt_tokens: 3_000, ms: 15_000 }));
  const long = Array.from({ length: 10 }, () => ({ prompt_tokens: 5_000, ms: 40_000 }));
  const samples = [...short, ...long];
  assert.equal(estimateModelWorkMs("paid_report", [3_000], 6, samples), 17_500);
  assert.equal(estimateModelWorkMs("paid_report", [3_000, 5_000], 6, samples), 42_500);
  assert.equal(estimateModelWorkMs("paid_report", [3_000, 5_000], 1, samples), 60_000);
  assert.ok(estimateModelWorkMs("report_rewrite", [2_500], 1, []) > 0);
  assert.ok(approximatePromptTokens("文章測試") > approximatePromptTokens("test"));
});
