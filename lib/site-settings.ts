import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { isSupabaseConfigured } from "@/lib/env";
import { WORD_1 } from "@/lib/chunk-prompts";
import { REASONING_EFFORTS, defaultEffort, defaultWritingModel, modelMatchesWritingProvider, writingModelProvider, type ReasoningEffort } from "@/lib/writing-model";

/**
 * Settings the owner edits on /admin/prompt, kept in public.site_settings
 * (migration 0009, service role only), with every saved prompt version in
 * site_setting_history (0010). Each server instance caches values briefly, so
 * a save shows up on the next scan within about 30 seconds.
 */

/**
 * The built-in report prompt: the mix1 candidate (struct1 plus the slip rule: a quotable grammar slip lowers a
 * sentence to Low). Jordan switched the site to it on 2026-10-21 after the 3,000-character backtest on 600 essays:
 * human essays in red fell from 9-13% to 1% (ELLIPSE) and from 21-27% to 6% (PELIC), with the held-out halves
 * the same, while the share of AI essays in red stayed close (about 5 points fewer on external AI essays). AUC
 * on human against AI rose from 0.88-0.90 to 0.95-0.96. Before that the site used struct1 (since 2026-10-20).
 *
 * Since 2026-10-23 it is word1 (mix1 without content-based safe signals: first person, anecdotes and named people no
 * longer lower the risk; predictable wording and plain-style moves count). A Claude-written reflective journal got
 * 96% on Turnitin and 1% here. On the same 134 samples, casual first-person AI in red rose from 0-33% to 61-83%, ESL
 * human stayed at 0%, formal human in red went from 8 to 11 of 32, and the DSE exemplar went from red to 20.
 * Revert = MIX_1. A prompt saved on /admin/prompt still takes precedence.
 */
const DEFAULT_REPORT_PROMPT = WORD_1;
const PROMPT_HISTORY_KEY = "scan_report_prompt";

export const SETTING_KEYS = {
  // A previous deployment can finish its in-flight Markdown reviews with its old setting.
  reportPrompt: "scan_report_prompt_20261125",
  model: "openai_model",
  effort: "openai_effort",
} as const;
type SettingKey = (typeof SETTING_KEYS)[keyof typeof SETTING_KEYS];

const CACHE_MS = 30_000;
const cache = new Map<SettingKey, { at: number; value: string | null }>();

/** The saved value, or null. Never throws: on any problem the caller's default is used. */
async function read(key: SettingKey, signal?: AbortSignal): Promise<string | null> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  let value: string | null = null;
  if (isSupabaseConfigured) {
    try {
      const query = createAdminClient().from("site_settings").select("value").eq("key", key);
      const { data } = await (signal ? query.abortSignal(signal) : query).maybeSingle<{ value: string }>();
      value = data?.value?.trim() || null;
    } catch {
      value = hit?.value ?? null;
    }
  }
  if (signal?.aborted) return hit?.value ?? null;
  cache.set(key, { at: Date.now(), value });
  return value;
}

async function write(key: SettingKey, value: string, userId: string, keepHistory: boolean): Promise<void> {
  const db = createAdminClient();
  const { error } = await db.from("site_settings").upsert({ key, value, updated_at: new Date().toISOString(), updated_by: userId });
  if (error) throw new Error("save failed");
  if (keepHistory) await db.from("site_setting_history").insert({ key: PROMPT_HISTORY_KEY, value, saved_by: userId });
  cache.delete(key);
}

async function remove(key: SettingKey): Promise<void> {
  const { error } = await createAdminClient().from("site_settings").delete().eq("key", key);
  if (error) throw new Error("reset failed");
  cache.delete(key);
}

/* ---------- report prompt ---------- */

export interface PromptSetting {
  /** The prompt in use: the owner's saved text, or the built-in default. */
  value: string;
  custom: boolean;
  updatedAt: string | null;
}

export interface PromptVersion {
  id: number;
  value: string;
  savedAt: string;
}

/** The system prompt for the free-scan report. */
export async function getScanReportPrompt(signal?: AbortSignal): Promise<string> {
  return (await read(SETTING_KEYS.reportPrompt, signal)) ?? DEFAULT_REPORT_PROMPT;
}

/** For the admin page: current prompt and whether it's the owner's own. */
export async function getScanReportSetting(): Promise<PromptSetting> {
  const { data } = await createAdminClient()
    .from("site_settings")
    .select("value,updated_at")
    .eq("key", SETTING_KEYS.reportPrompt)
    .maybeSingle<{ value: string; updated_at: string }>();
  const custom = data?.value?.trim();
  return custom
    ? { value: custom, custom: true, updatedAt: data!.updated_at }
    : { value: DEFAULT_REPORT_PROMPT, custom: false, updatedAt: null };
}

/** The last saved versions of the report prompt, newest first. */
export async function listPromptVersions(limit = 20): Promise<PromptVersion[]> {
  const { data } = await createAdminClient()
    .from("site_setting_history")
    .select("id,value,saved_at")
    .eq("key", PROMPT_HISTORY_KEY)
    .order("saved_at", { ascending: false })
    .limit(limit);
  return (data ?? []).map((r: { id: number; value: string; saved_at: string }) => ({ id: r.id, value: r.value, savedAt: r.saved_at }));
}

export async function getPromptVersion(id: number): Promise<string | null> {
  const { data } = await createAdminClient()
    .from("site_setting_history")
    .select("value")
    .eq("key", PROMPT_HISTORY_KEY)
    .eq("id", id)
    .maybeSingle<{ value: string }>();
  return data?.value ?? null;
}

export async function saveScanReportPrompt(value: string, userId: string): Promise<void> {
  await write(SETTING_KEYS.reportPrompt, value, userId, true);
}

export async function resetScanReportPrompt(): Promise<void> {
  await remove(SETTING_KEYS.reportPrompt);
}

/* ---------- model and reasoning ---------- */

/** Models offered in the admin picker for the active provider. */
export function writingModelChoices() {
  return writingModelProvider() === "DeepSeek"
    ? [{ id: "deepseek-flash", label: "DeepSeek Flash", note: "Default for reports and Writing Refinement." }]
    : [{ id: "gpt-6-luna", label: "GPT-6 Luna", note: "Default for reports and Writing Refinement." }];
}

export interface ModelSetting {
  model: string;
  effort: ReasoningEffort;
  /** Whether each value comes from the admin page (true) or Vercel / the default (false). */
  customModel: boolean;
  customEffort: boolean;
}

export async function getModelSetting(signal?: AbortSignal): Promise<ModelSetting> {
  const [model, effort] = await Promise.all([read(SETTING_KEYS.model, signal), read(SETTING_KEYS.effort, signal)]);
  const validModel = model && modelMatchesWritingProvider(model) ? model : null;
  const validEffort = (!model || validModel) && (REASONING_EFFORTS as readonly string[]).includes(effort ?? "") ? (effort as ReasoningEffort) : null;
  return {
    model: validModel ?? defaultWritingModel(),
    effort: validEffort ?? defaultEffort(),
    customModel: validModel !== null,
    customEffort: validEffort !== null,
  };
}

export async function saveModelSetting(model: string, effort: ReasoningEffort, userId: string): Promise<void> {
  await write(SETTING_KEYS.model, model, userId, false);
  await write(SETTING_KEYS.effort, effort, userId, false);
}

export async function resetModelSetting(): Promise<void> {
  await remove(SETTING_KEYS.model);
  await remove(SETTING_KEYS.effort);
}
