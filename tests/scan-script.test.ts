import { test } from "node:test";
import assert from "node:assert/strict";
import { stitchReport } from "../lib/auto-report/stitch";
import { contextLine, lookaheadLine, ratingsBySentence, reportScanEndMs, reviewerLines, quickScanDurationMs, scanDurationMs, scanPlan, scanPosition, scanScore, thinkingLine, verifyLine } from "../lib/auto-report/scan-script";
import { RateMeter } from "../components/reports/scan/rate-meter";

const sentence = (n: number) => `This is sentence number ${n} of the sample, written to have a fair length.`;
const paragraph = (start: number, count: number) => Array.from({ length: count }, (_, i) => sentence(start + i)).join(" ");
const essay = [paragraph(1, 5), paragraph(6, 4), paragraph(10, 6)].join("\n\n");
const answer = (flags: string[]) => `A. Sentence flags\n${flags.join("\n")}\n\nB. Paragraph overview\n\nC. Overall\n- Overall risk: Medium.`;

test("the scan numbers sentences the same way the report does", () => {
  const plan = scanPlan(essay);
  const result = stitchReport(essay, [{ idx: 0, ok: true, truncated: false, report: answer(["- No sentences flagged."]) }]);
  const reportSentences = result.paragraphs.flatMap((p) => p.sentences);
  assert.equal(plan.sentences.length, reportSentences.length);
  plan.sentences.forEach((x, i) => assert.equal(x.text, reportSentences[i].text));
  assert.equal(plan.paragraphs.length, 3);
  assert.equal(plan.pieces, 1);
});

test("the scan readout and scrolling chart use the same whole-report score throughout", () => {
  const result = stitchReport(essay, [{ idx: 0, ok: true, truncated: false, report: answer([]) }]);
  result.summary.countedShare = 1;
  result.summary.calibrated = .2949;
  const meter = new RateMeter();
  assert.equal(scanScore(null, 1), null);
  meter.step({ score: scanScore(result, 0), done: false }, 0);
  assert.equal(meter.cur, null);
  for (const revealed of [1, 2, 5, 15]) {
    meter.step({ score: scanScore(result, revealed), done: revealed === 15 }, revealed * 250);
    assert.equal(meter.cur, 1);
  }
  assert.deepEqual(meter.points.map(point => point.v), Array(4).fill(1));
  assert.equal(meter.settled, true);
});

test("scan logs point at the text but never say how it is judged", () => {
  const flags = ["- P1 S2 \"x\" | Risk: High | Signals 1, 4: repeated wording and even sentence lengths"];
  const result = stitchReport(essay, [{ idx: 0, ok: true, truncated: false, report: answer(flags) }]);
  const plan = scanPlan(essay);
  const ratings = ratingsBySentence(result);
  const lines = [
    ...plan.sentences.flatMap((x) => [lookaheadLine(x), verifyLine(x), thinkingLine(x), ...reviewerLines(x, ratings.get(x.n))]),
    ...plan.paragraphs.flatMap((p) => [contextLine(p.p, "start", 3), contextLine(p.p, "end", 3)]),
  ].map((l) => l.text);
  for (const t of lines) assert.doesNotMatch(t, /signal|repeat|rhythm|phrase|length|transition|connector|words?\b|×|avg|spread/i, t);
  assert.ok(lines.some((t) => /P1 S2 .*→ HIGH/.test(t)), "the real rating is shown");
  assert.ok(lines.some((t) => /paragraph 2 of 3/.test(t)));
});

test("scan length: a fixed rate per character, no floor or cap", () => {
  assert.equal(scanDurationMs(5_000), 70_000);
  assert.equal(scanDurationMs(500), 7_000);
  assert.equal(scanDurationMs(20_000), 280_000);
  assert.equal(quickScanDurationMs(2_000), 8_000);
  assert.equal(quickScanDurationMs(200), 800);
});

test("report playback always reserves time for Sol and grows with the work or the reading length", () => {
  assert.equal(reportScanEndMs({ chars: 500, pieces: 1 }), 140_000);
  assert.equal(reportScanEndMs({ chars: 5_000, pieces: 2 }), 140_000);
  assert.equal(reportScanEndMs({ chars: 8_000, pieces: 6 }), 140_000);
  assert.equal(reportScanEndMs({ chars: 8_000, pieces: 7 }), 225_000);
  assert.equal(reportScanEndMs({ chars: 20_000, pieces: 6 }), 304_000);
});

test("scan position walks through the sentences in order", () => {
  const plan = scanPlan(essay);
  assert.deepEqual(scanPosition(plan, 0), { index: 0, within: 0 });
  assert.equal(scanPosition(plan, 1).index, plan.sentences.length);
  let prev = 0;
  for (let f = 0; f <= 1; f += 0.01) {
    const { index } = scanPosition(plan, f);
    assert.ok(index >= prev);
    prev = index;
  }
});
