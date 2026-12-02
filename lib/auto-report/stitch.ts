/**
 * Turns the reviewer's answers for each piece of a text into one report for the
 * whole text. Pure functions, no I/O, so they can be tested.
 *
 * Each piece was reviewed on its own, so its "P2 S3" labels count from the
 * start of the piece. Here they are mapped back to the sentence's place in the
 * whole text, and the sentences are grouped by the paragraphs of the whole text.
 */

import { chunkText, type Chunk } from "@/lib/chunking";
import { parseReport, type Risk } from "@/lib/report-format";
import { splitSentences, type Sentence } from "@/lib/recheck";

export type Level = "high" | "medium" | "uncertain" | "low";
export type Overall = "low" | "moderate" | "elevated";
export type Signal8Mode = "countable" | "supporting";

export interface ReportSentence {
  /** 1-based place in the whole text. */
  n: number;
  text: string;
  risk: Level;
  /** Why the reviewer flagged it (signals), when it did. */
  why?: string;
  /** The validated signal numbers, when the report used the structured reviewer. */
  signals?: number[];
  /** Verbatim evidence checked against this sentence. */
  evidence?: string;
  /** The question to ask yourself, when the reviewer gave one. */
  ask?: string;
  /** Counts toward the AI score (see countsTowardScore). Reports made before 2026-10-24 never set it. */
  counts?: true;
}

export interface ReportParagraph {
  /** 1-based paragraph of the whole text. */
  p: number;
  /** The reviewer's rating of the paragraph; derived from its sentences when it gave none. */
  risk: Level;
  note?: string;
  sentences: ReportSentence[];
}

export interface GrammarNote {
  n: number;
  text: string;
  issue: string;
}

export interface AutoReportSummary {
  /** Legacy value stored before calibration was removed. */
  calibrated?: number;
  words: number;
  sentences: number;
  paragraphs: number;
  high: number;
  medium: number;
  uncertain: number;
  /** High + Medium sentences as a share of all sentences, 0 to 1. */
  flaggedShare: number;
  /** Paragraphs rated High or Medium. */
  riskyParagraphs: number;
  /** Sentences that count toward the AI score (see countsTowardScore); absent on reports made before 2026-10-24. */
  counted?: number;
  /** counted as a share of the reviewed sentences, 0 to 1; what the AI score is read from when present. */
  countedShare?: number;
  overall: Overall;
}

export interface AutoReportResult {
  /** Legacy metadata stored before calibration was removed. */
  calibration?: { version: string; confirmed: number[]; weighted?: { previousScore: number; weakShare: number } };
  version: 1;
  /** Stable sentence IDs and a validated response per piece. Absent on older reports. */
  reviewFormat?: 1;
  pieces: { total: number; reviewed: number };
  summary: AutoReportSummary;
  paragraphs: ReportParagraph[];
  grammar: GrammarNote[];
  /** Fingerprints of the text and of how the report was made, so the same text checked again finds this result (reuse.ts). Reports made before 2026-10-26 have none. */
  reuse?: { text: string; basis: string };
}

export interface PieceAnswer {
  idx: number;
  report: string;
  ok: boolean;
  truncated: boolean;
}

/**
 * The base size a text is cut into (characters). 3,000 to 4,000 separated AI text from human text best in
 * testing, and Jordan fixed 3,500 as the standing setting (2026-10-20). A text only slightly over (for example
 * 3,600) stays one piece: chunkText lets a piece grow to 1.25 times this size and joins a short tail.
 */
export const PIECE_SIZE = 3500;

export interface ScoreCurve {
  centre: number;
  steepness: number;
}

/**
 * The headline AI score (0 to 1) from the share of sentences flagged. Jordan asked (2026-10-20) for a figure that
 * leans to 0% or 100% instead of sitting in the middle: an S-curve pulls a share below its centre toward 0 and one
 * above it toward 100, stretched so 0 stays 0 and 1 stays 1. It keeps the order of texts. The centre was half until
 * 2026-10-22; Jordan moved it to 60% flagged because the rater also flags tidy formal human prose. Recomputed on the
 * backtest samples (pieces of 3,000, live prompt): 36 BAWE university essays written by people go from 36% to 14%
 * red; his 12 ChatGPT/Gemini essays stay 100% red; the Turnitin-labelled pair scores 70 (Turnitin 59%) and 40
 * (Turnitin 0%) instead of 88 and 68. The cost is AI written in an ESL student voice: 80% to 65% red.
 *
 * This curve now reads the share of ALL High and Medium sentences only for reports made before 2026-10-24 and for
 * the free scan. Newer reports are read from the counted sentences on COUNTED_CURVE.
 */
export const SCORE_CURVE: ScoreCurve = { centre: 0.6, steepness: 12 };

/**
 * The curve for the share of counted sentences (countsTowardScore), live since 2026-10-24 (Jordan: catching AI
 * matters more than a few more human texts marked). Recomputed on the word1 backtests (231 samples, 3,000-character
 * pieces): AI caught 101 -> 111 of 125, casual and reflective AI 43 -> 55 of 64, CCHU 9078 J1 (Turnitin 96%) red in
 * 3 of 3 runs instead of 0; formal human writing marked red 17 -> 13 of 54, ESL student essays 0 -> 1 of 48.
 */
export const COUNTED_CURVE: ScoreCurve = { centre: 0.4, steepness: 12 };

export function aiScore(share: number, c: ScoreCurve = SCORE_CURVE): number {
  const curve = (v: number) => 1 / (1 + Math.exp(-c.steepness * (v - c.centre)));
  const x = Math.min(1, Math.max(0, share));
  return (curve(x) - curve(0)) / (curve(1) - curve(0));
}

/**
 * Overall bands on the AI score scale, so the colour always matches the number shown: under 30 Low (green), 30 to
 * 59 Moderate (yellow), 60 and over Elevated (red) (Jordan, 2026-10-20). With the curve centred on 60% flagged that
 * is about 53% and 63.4% of sentences flagged; centred on 40% counted, about 33% and 43.5%. Guidance only; never a
 * percentage chance.
 */
export const SCORE_BANDS = { moderate: 0.3, elevated: 0.6 } as const;

export function overallFor(share: number, c: ScoreCurve = SCORE_CURVE): Overall {
  const score = aiScore(share, c);
  if (score >= SCORE_BANDS.elevated) return "elevated";
  if (score >= SCORE_BANDS.moderate) return "moderate";
  return "low";
}

/**
 * Whether a sentence counts toward the AI score: every High sentence, and a Medium one whose reasons cite signal 7
 * (template structure), 8 (predictable wording) or 9 (plain-style moves) of the word1 prompt. On the backtests the
 * other signals (ready-made academic phrases, runs of short tidy sentences, formal synonyms, flawless prose) fired
 * more on formal human writing than on AI, so a Medium sentence that only cites those is still shown but not
 * counted. A prompt saved on /admin/prompt that numbers its signals differently changes what this picks up.
 */
export function countsTowardScore(risk: Level, why?: string): boolean {
  if (risk === "high") return true;
  if (risk !== "medium" || !why) return false;
  const cited = /^\s*signals?\b([^:|]*)/i.exec(why);
  return Boolean(cited && /\b[789][a-z]?\b/i.test(cited[1]));
}

function countsStructured(risk: Level, signals: number[], mode: Signal8Mode): boolean {
  const hasStrongSignal = signals.includes(7) || signals.includes(9);
  if (mode === "supporting" && signals.includes(8)) {
    if (risk !== "medium" && risk !== "high") return false;
    const corroborating = new Set(signals.filter(signal => signal >= 1 && signal <= 9 && signal !== 8));
    return hasStrongSignal || (risk === "high" && corroborating.size >= 2);
  }
  return risk === "high" || (risk === "medium" && (hasStrongSignal || signals.includes(8)));
}

/** The share and curve a report's AI score is read from: counted sentences when the report has them, else all flagged ones. */
export function scoreBasis(summary: Pick<AutoReportSummary, "flaggedShare" | "countedShare">): { share: number; curve: ScoreCurve } {
  return summary.countedShare === undefined ? { share: summary.flaggedShare, curve: SCORE_CURVE } : { share: summary.countedShare, curve: COUNTED_CURVE };
}

/** A report's AI score, 0 to 1. */
export function reportScore(summary: Pick<AutoReportSummary, "flaggedShare" | "countedShare">): number {
  const { share, curve } = scoreBasis(summary);
  return aiScore(share, curve);
}

/** A report's overall band, on the same basis as its score. */
export function reportOverall(summary: Pick<AutoReportSummary, "flaggedShare" | "countedShare">): Overall {
  const score = reportScore(summary);
  if (score >= SCORE_BANDS.elevated) return "elevated";
  return score >= SCORE_BANDS.moderate ? "moderate" : "low";
}

/** Reuse the original sentence evidence when returning or copying an older report. */
export function withoutReportCalibration(report: AutoReportResult): AutoReportResult {
  if (report.calibration === undefined && report.summary.calibrated === undefined) return report;
  const { calibration, summary: { calibrated, ...summary }, ...rest } = report;
  return { ...rest, summary: { ...summary, overall: reportOverall(summary) } };
}

const toLevel = (r: Risk | undefined): Level => (r === "high" || r === "medium" || r === "uncertain" ? r : "low");
const RANK: Record<Level, number> = { low: 0, uncertain: 1, medium: 2, high: 3 };

const LOCATION = /^P(\d+)\s*S(\d+)\b/i;
const PARAGRAPH = /^P(\d+)\s*:/i;
const GRAMMAR = /^P(\d+)\s*S(\d+)\s*[:：]\s*(.+)$/i;

interface SentenceRead {
  risk: Level;
  why?: string;
  ask?: string;
  signals?: number[];
  evidence?: string;
}

export interface PieceRead {
  sentences: Map<number, SentenceRead>;
  paragraphs: Map<number, { risk: Level; note?: string }>;
  grammar: { n: number; issue: string }[];
}

/** Reads one piece's answer. Labels are mapped to whole-text sentence numbers (1-based) through the piece's own sentence list. */
function readPiece(report: string, chunk: Chunk): PieceRead | null {
  const local = splitSentences(chunk.text);
  if (local.length !== chunk.count) return null;
  const at = new Map(local.map((s, i) => [`${s.p}:${s.s}`, chunk.first + i + 1]));
  const out: PieceRead = { sentences: new Map(), paragraphs: new Map(), grammar: [] };
  // Paragraph ratings are per piece paragraph; map them to the whole-text paragraph through a sentence of it.
  let inGrammar = false;
  for (const b of parseReport(report)) {
    if (b.kind === "section") {
      inGrammar = /grammar/i.test(b.title);
      continue;
    }
    if (inGrammar) {
      const g = GRAMMAR.exec(b.text);
      const n = g && at.get(`${Number(g[1])}:${Number(g[2])}`);
      if (g && n) out.grammar.push({ n, issue: g[3].trim() });
      continue;
    }
    const sentence = LOCATION.exec(b.location ?? b.text);
    if (sentence && b.risk) {
      const n = at.get(`${Number(sentence[1])}:${Number(sentence[2])}`);
      if (n) out.sentences.set(n, { risk: toLevel(b.risk), why: b.notes?.join(" · ") || undefined, ask: b.question || undefined });
      continue;
    }
    const para = PARAGRAPH.exec(b.location ?? b.text);
    if (para && b.risk) {
      const first = local.find((s) => s.p === Number(para[1]));
      const n = first && at.get(`${first.p}:${first.s}`);
      if (n) out.paragraphs.set(n, { risk: toLevel(b.risk), note: b.notes?.join(" ") || undefined });
    }
  }
  return out;
}

function derivedParagraphRisk(sentences: ReportSentence[]): Level {
  // The reviewer's own rule: three high/medium sentences in a row is High, two in a row is Medium.
  let run = 0;
  let best = 0;
  for (const s of sentences) {
    run = s.risk === "high" || s.risk === "medium" ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return best >= 3 ? "high" : best === 2 ? "medium" : "low";
}

/**
 * Builds the whole-text report. `answers` are the pieces that were reviewed
 * (a missing or failed piece is simply not covered, and the counts say so).
 */
export function stitchReport(text: string, answers: PieceAnswer[], size = PIECE_SIZE): AutoReportResult {
  const all = splitSentences(text);
  const chunks = chunkText(text, size);
  const reads = new Map<number, PieceRead>();
  for (const a of answers) {
    const chunk = chunks[a.idx];
    if (!chunk || !a.ok || a.truncated) continue;
    const read = readPiece(a.report, chunk);
    if (read) reads.set(a.idx, read);
  }
  return assembleReport(text, all, chunks, reads);
}

export function assembleReport(
  text: string, all: readonly Sentence[], chunks: readonly Chunk[], reads: ReadonlyMap<number, PieceRead>,
  signal8: Signal8Mode = "countable",
): AutoReportResult {
  const bySentence = new Map<number, SentenceRead>();
  const paraNote = new Map<number, { risk: Level; note?: string }>();
  const grammar: GrammarNote[] = [];
  let reviewed = 0;
  const covered = new Set<number>();

  for (const [idx, read] of reads) {
    const chunk = chunks[idx];
    if (!chunk) continue;
    reviewed += 1;
    for (let i = 0; i < chunk.count; i++) covered.add(chunk.first + i + 1);
    for (const [n, v] of read.sentences) bySentence.set(n, v);
    for (const [n, v] of read.paragraphs) paraNote.set(all[n - 1].p, v);
    for (const g of read.grammar) grammar.push({ n: g.n, text: all[g.n - 1].text, issue: g.issue });
  }

  const paragraphs: ReportParagraph[] = [];
  for (const [i, s] of all.entries()) {
    const n = i + 1;
    let para = paragraphs[paragraphs.length - 1];
    if (!para || para.p !== s.p) {
      para = { p: s.p, risk: "low", sentences: [] };
      paragraphs.push(para);
    }
    const hit = bySentence.get(n);
    const counts = hit && covered.has(n) && (hit.signals
      ? countsStructured(hit.risk, hit.signals, signal8)
      : countsTowardScore(hit.risk, hit.why));
    para.sentences.push({
      n, text: s.text, risk: hit?.risk ?? "low",
      ...(hit?.why ? { why: hit.why } : {}),
      ...(hit?.signals ? { signals: hit.signals } : {}),
      ...(hit?.evidence ? { evidence: hit.evidence } : {}),
      ...(hit?.ask ? { ask: hit.ask } : {}),
      ...(counts ? { counts: true as const } : {}),
    });
  }
  for (const para of paragraphs) {
    const given = paraNote.get(para.p);
    const derived = derivedParagraphRisk(para.sentences);
    // Take the stricter of the reviewer's rating and the sentence rule, so a paragraph never looks safer than its sentences.
    const risk = given && RANK[given.risk] > RANK[derived] ? given.risk : derived;
    para.risk = risk;
    if (given?.note) para.note = given.note;
  }

  const count = (r: Level) => all.filter((_, i) => bySentence.get(i + 1)?.risk === r && covered.has(i + 1)).length;
  const high = count("high");
  const medium = count("medium");
  const reviewedSentences = covered.size;
  const flaggedShare = reviewedSentences ? (high + medium) / reviewedSentences : 0;
  const counted = paragraphs.reduce((sum, p) => sum + p.sentences.filter((x) => x.counts).length, 0);
  const countedShare = reviewedSentences ? counted / reviewedSentences : 0;
  return {
    version: 1,
    pieces: { total: chunks.length, reviewed },
    summary: {
      words: text.trim() ? text.trim().split(/\s+/).length : 0,
      sentences: all.length,
      paragraphs: paragraphs.length,
      high,
      medium,
      uncertain: count("uncertain"),
      flaggedShare,
      riskyParagraphs: paragraphs.filter((p) => p.risk === "high" || p.risk === "medium").length,
      counted,
      countedShare,
      overall: overallFor(countedShare, COUNTED_CURVE),
    },
    paragraphs,
    grammar: grammar.sort((a, b) => a.n - b.n),
  };
}
