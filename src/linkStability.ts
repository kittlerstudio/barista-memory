import { connect } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import { config } from "./config.js";

/**
 * How steady the link to the machine is, measured from the box that runs the
 * archive.
 *
 * The machine does not report its Wi-Fi signal (/api/status carries mode and
 * two temperatures, /api/settings only the SSID), so the link is judged by what
 * the archive sees of it: how long a TCP connect to the machine's web port
 * takes, and how often none gets through. A connect, not an HTTP request: it
 * costs the ESP32 next to nothing, so probing every few seconds cannot disturb a
 * shot, and it still shows exactly the failure that mattered — a machine that
 * is on and lit but silent for minutes on end (2026-12-04, the ingest log full
 * of timeouts).
 *
 * Probes are folded into one row per minute on write: 17 000 rows a day would
 * say nothing a minute's count, mean and worst case do not.
 */

/** A connect that takes longer than this counts as no answer. */
export const PROBE_TIMEOUT_MS = 2000;
/** An answer slower than this counts as slow; a LAN connect is a few ms, Wi-Fi in power save tens. */
export const SLOW_MS = 200;
/** Minutes of probes kept. */
const KEEP_DAYS = 30;

export type LinkRange = "1h" | "24h" | "7d";

/** Window and bar width of each range the kiosk offers. */
const RANGES: Record<LinkRange, { windowS: number; bucketS: number }> = {
  "1h": { windowS: 3600, bucketS: 60 },
  "24h": { windowS: 86_400, bucketS: 600 },
  "7d": { windowS: 7 * 86_400, bucketS: 3600 },
};

export function isLinkRange(value: string | null): value is LinkRange {
  return value != null && value in RANGES;
}

/**
 * Time to open a TCP connection to the machine, in ms, or null when nothing
 * answered in time. A refused connection is an answer: the machine is there.
 */
export function probeLink(host: string, port: number, timeoutMs = PROBE_TIMEOUT_MS): Promise<number | null> {
  return new Promise((resolve) => {
    const started = performance.now();
    const socket = connect({ host, port });
    let settled = false;
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(performance.now() - started));
    socket.once("timeout", () => finish(null));
    socket.once("error", (error: NodeJS.ErrnoException) =>
      finish(error.code === "ECONNREFUSED" ? performance.now() - started : null)
    );
  });
}

/** Fold one probe into its minute. `rttMs` null is a probe nothing answered. */
export function recordProbe(db: DatabaseSync, rttMs: number | null, nowS = Math.floor(Date.now() / 1000)): void {
  const answered = rttMs != null;
  db.prepare(
    `INSERT INTO link_samples (minute, probes, failures, slow, rtt_sum_ms, rtt_max_ms, last_at, last_rtt_ms)
     VALUES (?, 1, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(minute) DO UPDATE SET
       probes = probes + 1,
       failures = failures + excluded.failures,
       slow = slow + excluded.slow,
       rtt_sum_ms = rtt_sum_ms + excluded.rtt_sum_ms,
       rtt_max_ms = CASE
         WHEN excluded.rtt_max_ms IS NULL THEN rtt_max_ms
         WHEN rtt_max_ms IS NULL THEN excluded.rtt_max_ms
         ELSE MAX(rtt_max_ms, excluded.rtt_max_ms) END,
       last_at = excluded.last_at,
       last_rtt_ms = excluded.last_rtt_ms`
  ).run(
    Math.floor(nowS / 60) * 60,
    answered ? 0 : 1,
    answered && rttMs > SLOW_MS ? 1 : 0,
    answered ? rttMs : 0,
    answered ? rttMs : null,
    nowS,
    answered ? rttMs : null
  );
}

export function pruneLinkSamples(db: DatabaseSync, nowS = Math.floor(Date.now() / 1000)): void {
  db.prepare("DELETE FROM link_samples WHERE minute < ?").run(nowS - KEEP_DAYS * 86_400);
}

interface MinuteRow {
  minute: number;
  probes: number;
  failures: number;
  slow: number;
  rtt_sum_ms: number;
  rtt_max_ms: number | null;
  last_at: number;
  last_rtt_ms: number | null;
}

export type BucketState = "none" | "ok" | "slow" | "lossy" | "silent";
export type LinkGrade = "nodata" | "stable" | "unstable" | "silent";

export interface LinkBucket {
  t: number;
  state: BucketState;
  probes: number;
  failures: number;
  avg_ms: number | null;
  max_ms: number | null;
}

export interface LinkSilence {
  from: number;
  /** Last minute with no answer; the run may still be going on. */
  to: number;
  minutes: number;
}

export interface LinkReport {
  range: LinkRange;
  since: number;
  until: number;
  bucket_s: number;
  grade: LinkGrade;
  /** The newest probe; the caller judges whether it is fresh. */
  now: { at: number; rtt_ms: number | null } | null;
  probes: number;
  /** Share of probes, in minutes where the machine answered at all, that got no answer. */
  loss_pct: number | null;
  avg_ms: number | null;
  max_ms: number | null;
  slow_pct: number | null;
  silences: LinkSilence[];
  silent_minutes: number;
  buckets: LinkBucket[];
}

/** A bucket is lossy from this share of failed probes, slow from this share of slow answers. */
const LOSSY_SHARE = 0.05;
const SLOW_SHARE = 0.1;
/**
 * A window is unstable from this share of its answering minutes being lossy:
 * a day with one flaky half hour has a tiny overall loss figure and is still
 * not a stable day (2026-12-04), so the figure alone cannot be the verdict.
 */
const UNSTABLE_MINUTES_SHARE = 0.02;

function stateOf(probes: number, failures: number, slow: number): BucketState {
  if (probes === 0) return "none";
  if (failures === probes) return "silent";
  if (failures / probes >= LOSSY_SHARE) return "lossy";
  if (slow / (probes - failures) >= SLOW_SHARE) return "slow";
  return "ok";
}

/**
 * The link over `range`, as bars and a handful of figures.
 *
 * A machine that is switched off answers nothing, which looks the same as a
 * dropped link, so the loss figure counts only minutes in which something
 * answered; the stretches of total silence are listed apart (`silences`) and
 * the reader, who knows whether the machine was off, judges them.
 */
export function linkReport(db: DatabaseSync, range: LinkRange, nowS = Math.floor(Date.now() / 1000)): LinkReport {
  const { windowS, bucketS } = RANGES[range];
  const count = windowS / bucketS;
  const lastStart = Math.floor(nowS / bucketS) * bucketS;
  const firstStart = lastStart - (count - 1) * bucketS;

  const rows = db
    .prepare("SELECT * FROM link_samples WHERE minute >= ? ORDER BY minute")
    .all(firstStart) as unknown as MinuteRow[];

  const groups = new Map<number, { probes: number; failures: number; slow: number; sum: number; max: number | null }>();
  for (const r of rows) {
    const key = Math.floor(r.minute / bucketS) * bucketS;
    const g = groups.get(key) ?? { probes: 0, failures: 0, slow: 0, sum: 0, max: null };
    g.probes += r.probes;
    g.failures += r.failures;
    g.slow += r.slow;
    g.sum += r.rtt_sum_ms;
    if (r.rtt_max_ms != null) g.max = Math.max(g.max ?? 0, r.rtt_max_ms);
    groups.set(key, g);
  }

  const round = (n: number) => Math.round(n * 10) / 10;
  const buckets: LinkBucket[] = [];
  for (let i = 0; i < count; i++) {
    const t = firstStart + i * bucketS;
    const g = groups.get(t);
    const answered = g ? g.probes - g.failures : 0;
    buckets.push({
      t,
      state: g ? stateOf(g.probes, g.failures, g.slow) : "none",
      probes: g?.probes ?? 0,
      failures: g?.failures ?? 0,
      avg_ms: g && answered > 0 ? round(g.sum / answered) : null,
      max_ms: g?.max != null ? round(g.max) : null,
    });
  }

  let probes = 0, failures = 0, answeredProbes = 0, answeringMinuteProbes = 0, answeringMinuteFailures = 0;
  let answeringMinutes = 0, lossyMinutes = 0;
  let slow = 0, sum = 0, max: number | null = null;
  const silences: LinkSilence[] = [];
  let run: LinkSilence | null = null;
  let silentMinutes = 0;
  for (const r of rows) {
    probes += r.probes;
    failures += r.failures;
    const answered = r.probes - r.failures;
    answeredProbes += answered;
    slow += r.slow;
    sum += r.rtt_sum_ms;
    if (r.rtt_max_ms != null) max = Math.max(max ?? 0, r.rtt_max_ms);
    const silent = r.failures === r.probes;
    if (!silent) {
      answeringMinuteProbes += r.probes;
      answeringMinuteFailures += r.failures;
      answeringMinutes++;
      if (r.failures / r.probes >= LOSSY_SHARE) lossyMinutes++;
    }
    // A minute with no row is a minute nobody was probing, not a silent one.
    if (silent) {
      silentMinutes++;
      if (run && r.minute - run.to === 60) { run.to = r.minute; run.minutes++; }
      else { run = { from: r.minute, to: r.minute, minutes: 1 }; silences.push(run); }
    } else run = null;
  }

  const newest = rows.at(-1);
  const lossPct = answeringMinuteProbes > 0 ? round((answeringMinuteFailures / answeringMinuteProbes) * 100) : null;
  const slowPct = answeredProbes > 0 ? round((slow / answeredProbes) * 100) : null;
  const silentNow = newest != null && newest.probes === newest.failures && nowS - newest.last_at < 120;

  let grade: LinkGrade = "stable";
  if (probes === 0) grade = "nodata";
  else if (silentNow) grade = "silent";
  else if ((lossPct ?? 0) >= 2 || (slowPct ?? 0) >= 20 || (answeringMinutes > 0 && lossyMinutes / answeringMinutes >= UNSTABLE_MINUTES_SHARE)) grade = "unstable";

  return {
    range,
    since: firstStart,
    until: nowS,
    bucket_s: bucketS,
    grade,
    now: newest ? { at: newest.last_at, rtt_ms: newest.last_rtt_ms != null ? round(newest.last_rtt_ms) : null } : null,
    probes,
    loss_pct: lossPct,
    avg_ms: answeredProbes > 0 ? round(sum / answeredProbes) : null,
    max_ms: max != null ? round(max) : null,
    slow_pct: slowPct,
    // Newest first, and not the whole week's: the screen has room for a few.
    silences: silences.slice(-10).reverse(),
    silent_minutes: silentMinutes,
    buckets,
  };
}

/**
 * Probe the machine on a timer until stopped. A timer of its own, not a step
 * of the ingest loop: a pass can run for a minute and the link is worth
 * watching exactly while it does.
 */
export function startLinkMonitor(db: DatabaseSync): () => void {
  const everyS = config.linkProbeIntervalS;
  if (!(everyS > 0)) return () => {};
  const port = config.deviceProtocol === "wss" ? 443 : 80;
  let busy = false;
  let stopped = false;
  let lastPrune = 0;
  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const rtt = await probeLink(config.deviceHost, port);
      if (stopped) return;
      recordProbe(db, rtt);
      const now = Date.now();
      if (now - lastPrune > 6 * 3600_000) { lastPrune = now; pruneLinkSamples(db); }
    } catch (error) {
      console.error(`link probe failed: ${error instanceof Error ? error.message : error}`);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, everyS * 1000);
  void tick();
  return () => { stopped = true; clearInterval(timer); };
}
