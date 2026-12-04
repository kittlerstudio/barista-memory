import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./db/db.js";
import { linkReport, pruneLinkSamples, probeLink, recordProbe, SLOW_MS } from "./linkStability.js";

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "bm-link-"));
  const db = openDatabase(join(dir, "archive.db"));
  return { db, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

// A minute boundary, so the probes below land in the minutes they name.
const NOW = 1_800_000_000 - (1_800_000_000 % 3600) + 3600;

test("recordProbe folds probes into their minute", () => {
  const { db, done } = scratch();
  recordProbe(db, 10, NOW);
  recordProbe(db, 30, NOW + 10);
  recordProbe(db, null, NOW + 20);
  recordProbe(db, SLOW_MS + 50, NOW + 30);
  const rows = db.prepare("SELECT * FROM link_samples").all() as any[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].probes, 4);
  assert.equal(rows[0].failures, 1);
  assert.equal(rows[0].slow, 1);
  assert.equal(rows[0].rtt_sum_ms, 10 + 30 + SLOW_MS + 50);
  assert.equal(rows[0].rtt_max_ms, SLOW_MS + 50);
  assert.equal(rows[0].last_at, NOW + 30);
  done();
});

test("a failed probe leaves the minute's worst answer alone, and a minute of failures has none", () => {
  const { db, done } = scratch();
  recordProbe(db, null, NOW);
  recordProbe(db, null, NOW + 10);
  const [row] = db.prepare("SELECT * FROM link_samples").all() as any[];
  assert.equal(row.rtt_max_ms, null);
  assert.equal(row.last_rtt_ms, null);
  recordProbe(db, 12, NOW + 20);
  assert.equal((db.prepare("SELECT rtt_max_ms FROM link_samples").get() as any).rtt_max_ms, 12);
  done();
});

test("linkReport: loss counts only minutes where something answered; silence is listed apart", () => {
  const { db, done } = scratch();
  const BASE = NOW - 3000; // inside the 1 h window, which starts a minute after NOW - 3600
  // 10 minutes: 3 clean, 1 with one failure of six, 4 silent, 2 clean.
  const minute = (i: number, answers: number, failures: number, rtt = 20) => {
    for (let k = 0; k < answers; k++) recordProbe(db, rtt, BASE + i * 60 + k * 10);
    for (let k = 0; k < failures; k++) recordProbe(db, null, BASE + i * 60 + (answers + k) * 10);
  };
  for (let i = 0; i < 3; i++) minute(i, 6, 0);
  minute(3, 5, 1);
  for (let i = 4; i < 8; i++) minute(i, 0, 6);
  for (let i = 8; i < 10; i++) minute(i, 6, 0);

  const r = linkReport(db, "1h", NOW);
  assert.equal(r.probes, 60);
  assert.equal(r.loss_pct, Math.round((1 / 36) * 1000) / 10); // 1 failed of the 36 probes in answering minutes
  assert.equal(r.silent_minutes, 4);
  assert.equal(r.silences.length, 1);
  assert.deepEqual(r.silences[0], { from: BASE + 4 * 60, to: BASE + 7 * 60, minutes: 4 });
  assert.equal(r.avg_ms, 20);
  assert.equal(r.buckets.length, 60);
  assert.equal(r.buckets.find((b) => b.t === BASE + 5 * 60)?.state, "silent");
  assert.equal(r.buckets.find((b) => b.t === BASE + 3 * 60)?.state, "lossy");
  assert.equal(r.buckets.find((b) => b.t === BASE + 1 * 60)?.state, "ok");
  assert.equal(r.buckets.find((b) => b.t === BASE + 30 * 60)?.state, "none");
  done();
});

test("linkReport: a minute with no row breaks a silent stretch instead of extending it", () => {
  const { db, done } = scratch();
  recordProbe(db, null, NOW - 300);
  recordProbe(db, null, NOW - 240);
  // the daemon was down for two minutes
  recordProbe(db, null, NOW - 60);
  const r = linkReport(db, "1h", NOW);
  assert.equal(r.silences.length, 2);
  assert.equal(r.silent_minutes, 3);
  done();
});

test("linkReport: grade follows what is happening now and how the window went", () => {
  const { db, done } = scratch();
  assert.equal(linkReport(db, "24h", NOW).grade, "nodata");

  for (let i = 0; i < 20; i++) recordProbe(db, 15, NOW - 1200 + i * 10);
  assert.equal(linkReport(db, "24h", NOW).grade, "stable");

  // 1 failed in 3 probes in the newest minute: well over 2 % loss.
  recordProbe(db, null, NOW - 10);
  recordProbe(db, 15, NOW - 5);
  assert.equal(linkReport(db, "24h", NOW).grade, "unstable");

  // Fresh, all failed: silent.
  const all = scratch();
  recordProbe(all.db, null, NOW - 20);
  recordProbe(all.db, null, NOW - 10);
  assert.equal(linkReport(all.db, "1h", NOW).grade, "silent");
  // The same silence an hour on is history, not "now".
  assert.notEqual(linkReport(all.db, "1h", NOW + 3600).grade, "silent");
  all.done();
  done();
});

test("linkReport: a day with a flaky stretch is unstable even though its overall loss is small", () => {
  const { db, done } = scratch();
  // 600 clean minutes, then 20 minutes with one failed probe in six: 0.6 % loss overall.
  for (let i = 0; i < 600; i++) for (let k = 0; k < 6; k++) recordProbe(db, 15, NOW - 40_000 + i * 60 + k * 10);
  assert.equal(linkReport(db, "24h", NOW).grade, "stable");
  for (let i = 600; i < 620; i++) {
    for (let k = 0; k < 5; k++) recordProbe(db, 15, NOW - 40_000 + i * 60 + k * 10);
    recordProbe(db, null, NOW - 40_000 + i * 60 + 50);
  }
  const r = linkReport(db, "24h", NOW);
  assert.ok((r.loss_pct ?? 0) < 2);
  assert.equal(r.grade, "unstable");
  done();
});

test("linkReport: 24h and 7d regroup the same minutes", () => {
  const { db, done } = scratch();
  recordProbe(db, 10, NOW - 7200);
  recordProbe(db, 90, NOW - 7200 + 120);
  const day = linkReport(db, "24h", NOW);
  assert.equal(day.buckets.length, 144);
  assert.equal(day.bucket_s, 600);
  const week = linkReport(db, "7d", NOW);
  assert.equal(week.buckets.length, 168);
  assert.equal(week.buckets.filter((b) => b.probes > 0).length, 1);
  assert.equal(week.buckets.find((b) => b.probes > 0)?.max_ms, 90);
  done();
});

test("pruneLinkSamples drops what is older than the keep window", () => {
  const { db, done } = scratch();
  recordProbe(db, 10, NOW - 40 * 86_400);
  recordProbe(db, 10, NOW);
  pruneLinkSamples(db, NOW);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM link_samples").get() as any).n, 1);
  done();
});

test("probeLink: an open port answers, a closed one is still an answer, a silent address is null", async () => {
  const server = createServer((s) => s.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const rtt = await probeLink("127.0.0.1", port, 1000);
  assert.ok(rtt != null && rtt >= 0 && rtt < 1000);
  await new Promise((resolve) => server.close(resolve));
  // Nothing listens any more: the host refuses, which proves it is there.
  assert.notEqual(await probeLink("127.0.0.1", port, 1000), null);
  // 192.0.2.0/24 is reserved for documentation and never answers.
  assert.equal(await probeLink("192.0.2.1", 80, 300), null);
});
