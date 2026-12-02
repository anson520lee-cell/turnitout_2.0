import assert from "node:assert/strict";
import { test } from "node:test";
import { aiScore, COUNTED_CURVE, reportScore, withoutReportCalibration, type AutoReportResult, type ReportSentence } from "../lib/auto-report/stitch";
import { needsWholeDraftReview } from "../lib/auto-report/review";

function report(sentences: ReportSentence[]): AutoReportResult {
  return {
    version: 1, reviewFormat: 1, pieces: { total: 1, reviewed: 1 }, grammar: [],
    summary: { words: 10, sentences: sentences.length, paragraphs: 1, high: 2, medium: 2, uncertain: 1,
      riskyParagraphs: 1, flaggedShare: 1, counted: 1, countedShare: 1 / sentences.length, overall: "low" },
    paragraphs: [{ p: 1, risk: "high", sentences }],
  };
}

test("whole-draft review requires a score below 30% and counted evidence in three paragraphs", () => {
  const first: ReportSentence = { n: 1, text: "First.", risk: "high", counts: true };
  const second: ReportSentence = { n: 2, text: "Second.", risk: "medium", counts: true, signals: [7] };
  const third: ReportSentence = { n: 3, text: "Third.", risk: "medium", counts: true, signals: [9] };
  function draft(three: ReportSentence, countedShare = .30): AutoReportResult {
    const result = report([first, second, three]);
    return {
      ...result,
      summary: { ...result.summary, paragraphs: 3, countedShare },
      paragraphs: [first, second, three].map((sentence, i) => ({ p: i + 1, risk: sentence.risk, sentences: [sentence] })),
    };
  }

  assert.equal(needsWholeDraftReview(draft(third)), true);
  assert.equal(needsWholeDraftReview(draft(third, .40)), false);
  assert.equal(needsWholeDraftReview(draft({ n: 3, text: third.text, risk: "high" })), false);
  assert.equal(needsWholeDraftReview(draft({ ...third, signals: [8] })), false);
  const singleParagraph = report([first, second, third]);
  singleParagraph.summary.countedShare = .30;
  assert.equal(needsWholeDraftReview(singleParagraph), false);
});

test("reopening a capped report uses the original counted sentences and updates its risk band", () => {
  for (const [counted, total] of [[11, 12], [8, 9]]) {
    const sentences: ReportSentence[] = Array.from({ length: total }, (_, i) => ({
      n: i + 1, text: `Sentence ${i + 1}.`, risk: "high", ...(i < counted ? { counts: true as const } : {}),
    }));
    const old = report(sentences);
    old.summary = { ...old.summary, high: total, counted, countedShare: counted / total, calibrated: .2949 };
    old.calibration = { version: "2026-11-28-weighted-evidence-v8", confirmed: [] };
    const result = withoutReportCalibration(old);
    assert.equal(result.summary.overall, "elevated");
    assert.equal(result.summary.calibrated, undefined);
    assert.equal(result.calibration, undefined);
    assert.equal(reportScore(result.summary), aiScore(counted / total, COUNTED_CURVE));
    assert.equal(Math.round(reportScore(result.summary) * 100), 100);
    assert.equal(old.summary.calibrated, .2949);
  }
});
