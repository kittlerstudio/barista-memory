import Anthropic from "@anthropic-ai/sdk";
import type { DatabaseSync } from "node:sqlite";
import { config } from "../config.js";
import { loadArchivedShot } from "../shots.js";
import { verdictFor } from "../dialin.js";
import { getAnalysis } from "../anomaly.js";
import { eraOf } from "../events.js";
import { printerSettings } from "../printer/index.js";
import { setCaption, CAPTION_MAX_CHARS, type Caption } from "../captions.js";
import { CAPTION_PROMPT } from "./prompt.js";
import { anthropicClient, assistantEnabled } from "./chat.js";
import { recordUsage, usageOf } from "./conversations.js";
import { currentStock } from "../coffeeStats.js";
import { maintenanceStatus } from "../maintenance.js";

/**
 * A receipt caption from the assistant: one call with the shot's facts in
 * and a JSON object out, no tools. Kept apart from the chat loop on
 * purpose — the daemon calls this right before an automatic print, so it
 * has to be quick, bounded and easy to skip when the cloud is not there.
 */

export type CaptionResult = { ok: true; caption: Caption } | { ok: false; code: "ASSISTANT_OFF" | "SHOT_NOT_FOUND" | "REFUSED" | "BAD_OUTPUT" | "CAPTION_FAILED"; message: string };

/** How long the daemon waits for a caption before printing without one. */
export const AUTO_CAPTION_TIMEOUT_MS = 20_000;

/**
 * How long a print asked for by hand waits for a line the daemon has not
 * written yet (the button can be quicker than the archive pass). Someone is
 * standing at the printer, so it is short; past it the built-in line prints.
 */
export const PRINT_CAPTION_TIMEOUT_MS = 8_000;

/** Earlier shots of the same coffee the caption may compare with. */
const PRIOR_SHOTS = 4;

function factsFor(db: DatabaseSync, shotId: number) {
  const loaded = loadArchivedShot(db, shotId, false);
  if (!loaded) return null;
  const c = loaded.context;
  const s = loaded.shot?.summary;
  const when = new Date(c.started_at * 1000);
  const local = (o: Intl.DateTimeFormatOptions) => when.toLocaleString("en-GB", o);
  const phases = ((loaded.shot?.phases ?? []) as Array<{ name: string; duration_seconds: number }>)
    .map((p) => ({ name: p.name, s: Math.round(p.duration_seconds * 10) / 10 }));
  const stock = currentStock(db);
  const todays = db.prepare("SELECT COUNT(*) AS n FROM shot_context WHERE started_at >= ? AND started_at <= ?")
    .get(c.started_at - (when.getHours() * 3600 + when.getMinutes() * 60 + when.getSeconds()), c.started_at) as { n: number };
  const prior = c.coffee_id != null
    ? db.prepare("SELECT id, started_at, duration_ms, ratio, rating, grind_setting, dose_g FROM shot_context WHERE coffee_id = ? AND started_at < ? ORDER BY started_at DESC LIMIT ?").all(c.coffee_id, c.started_at, PRIOR_SHOTS)
    : [];
  return {
    shot_id: c.id,
    when: when.toISOString(),
    // The clock on the wall, not UTC: "a seven o'clock shot" is a fact worth a line.
    local_time: local({ weekday: "long", hour: "2-digit", minute: "2-digit" }),
    coffee_number_today: todays.n,
    bean: c.bean, roaster: c.roaster, roast_date: c.roast_date,
    shots_of_this_coffee_before: prior.length,
    grind_setting: c.grind_setting, dose_g: c.dose_g,
    cup_g: c.stable_weight_g, ratio: c.ratio,
    duration_s: c.duration_ms != null ? Math.round(c.duration_ms / 100) / 10 : null,
    preinfusion_s: s?.extraction?.preinfusion_time_seconds ?? null,
    temperature_avg_c: s?.temperature?.average_celsius ?? null,
    peak_pressure_bar: s?.pressure?.max_bar ?? null,
    average_flow_ml_s: s?.flow?.average_flow_rate_ml_s ?? null,
    first_drip_s: s?.flow?.time_to_first_drip_seconds ?? null,
    profile: loaded.shot?.metadata?.profile_name ?? null,
    phases,
    machine_settledness_pct: c.machine_settledness,
    rating: c.rating, taste_note: c.taste_note,
    era: eraOf(db, c.started_at)?.title ?? null,
    verdict: verdictFor(db, c),
    analysis_flags: getAnalysis(db, c.id)?.flags ?? [],
    previous_shots_same_coffee: prior,
    bag_left_g: stock?.coffee_id === c.coffee_id ? stock?.remaining_g ?? null : null,
    maintenance_overdue: maintenanceStatus(db).filter((m) => m.enabled && m.state === "due").map((m) => m.key),
  };
}

export async function suggestCaption(db: DatabaseSync, shotId: number, options: { timeoutMs?: number } = {}): Promise<CaptionResult> {
  if (!assistantEnabled()) return { ok: false, code: "ASSISTANT_OFF", message: "No Anthropic API key configured" };
  const facts = factsFor(db, shotId);
  if (!facts) return { ok: false, code: "SHOT_NOT_FOUND", message: `Shot ${shotId} is not in the archive` };
  const lang = printerSettings(db).lang === "cs" ? "Czech" : "English";
  try {
    const response = await anthropicClient().messages.create(
      {
        model: config.captionModel,
        max_tokens: 1024,
        system: [{ type: "text", text: CAPTION_PROMPT }],
        messages: [{ role: "user", content: `Language: ${lang}.\nFacts:\n${JSON.stringify(facts)}` }],
        output_config: {
          effort: "low",
          format: {
            type: "json_schema",
            schema: { type: "object", properties: { caption: { type: "string" } }, required: ["caption"], additionalProperties: false },
          },
        },
      },
      { timeout: options.timeoutMs ?? AUTO_CAPTION_TIMEOUT_MS, maxRetries: 0 }
    );
    recordUsage(db, null, "caption", config.captionModel, usageOf(response.usage));
    if (response.stop_reason === "refusal") return { ok: false, code: "REFUSED", message: response.stop_details?.explanation ?? "The model declined" };
    const text = response.content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text).join("");
    let caption: string;
    try { caption = String((JSON.parse(text) as { caption?: unknown }).caption ?? ""); } catch { return { ok: false, code: "BAD_OUTPUT", message: `Not the expected JSON: ${text.slice(0, 80)}` }; }
    // The prompt asks for 120; the column takes 160. Anything longer is cut at a word, not printed as a paragraph.
    if (caption.length > CAPTION_MAX_CHARS) caption = caption.slice(0, CAPTION_MAX_CHARS).replace(/\s+\S*$/, "");
    const stored = setCaption(db, shotId, caption, "assistant");
    if (!stored) return { ok: false, code: "BAD_OUTPUT", message: "The model returned an empty caption" };
    return { ok: true, caption: stored };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, code: "CAPTION_FAILED", message };
  }
}
