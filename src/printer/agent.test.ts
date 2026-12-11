import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { createAgentServer } from "./agent.js";
import { agentBaseUrl } from "./agentProtocol.js";
import { printViaAgent, statusViaAgent, scanViaAgent, probeAgent, PROBE_TIMEOUT_MS } from "./agentClient.js";
import type { PrinterDriver } from "./link.js";
import { openDatabase } from "../db/db.js";
import { printTest, printerReach, updatePrinterSettings, printerSettings } from "./index.js";

const MAC = "48:0F:57:00:00:01";

function fakeDriver(overrides: Partial<PrinterDriver> = {}) {
  const jobs: { mac: string; rows: Uint8Array; lines: number; intensity: number }[] = [];
  const driver: PrinterDriver = {
    available: async () => true,
    print: async (mac, rows, lines, intensity) => { jobs.push({ mac, rows: Uint8Array.from(rows), lines, intensity }); return { lines, completed: true }; },
    status: async () => ({ raw: "", battery: 80, temperature: 30, ready: true, error_code: 0 }),
    scan: async () => [{ address: MAC, name: "MXW01", rssi: -60, printer_like: true }],
    ...overrides,
  };
  return { driver, jobs };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function close(server: { close(cb: () => void): unknown }): Promise<void> {
  return new Promise((r) => server.close(() => r()));
}

function rowsOf(lines: number): Uint8Array {
  const rows = new Uint8Array(lines * 48);
  for (let i = 0; i < rows.length; i++) rows[i] = (i * 7) & 0xff;
  return rows;
}

test("print host normalises to a base URL with the agent's port", () => {
  assert.equal(agentBaseUrl(""), null);
  assert.equal(agentBaseUrl("  "), null);
  assert.equal(agentBaseUrl("192.168.1.113"), "http://192.168.1.113:8093");
  assert.equal(agentBaseUrl("kiosk:9000"), "http://kiosk:9000");
  assert.equal(agentBaseUrl("http://kiosk:8093/"), "http://kiosk:8093");
  assert.throws(() => agentBaseUrl("http://"));
});

test("a job reaches the driver byte for byte", async () => {
  const { driver, jobs } = fakeDriver();
  const server = createAgentServer({ driver, log: () => {} });
  const url = await listen(server);
  try {
    const rows = rowsOf(120);
    const result = await printViaAgent({ url, token: "" }, MAC, rows, 120, 93);
    assert.deepEqual(result, { ok: true, lines: 120, completed: true });
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].mac, MAC);
    assert.equal(jobs[0].intensity, 93);
    assert.deepEqual(jobs[0].rows, rows);

    const status = await statusViaAgent({ url, token: "" }, MAC);
    assert.equal(status.ok && status.status.battery, 80);
    const scan = await scanViaAgent({ url, token: "" }, 1);
    assert.equal(scan.ok && scan.devices[0].name, "MXW01");
  } finally {
    await close(server);
  }
});

test("a token on the agent is required and checked", async () => {
  const { driver } = fakeDriver();
  const server = createAgentServer({ driver, token: "s3cret", log: () => {} });
  const url = await listen(server);
  try {
    const refused = await probeAgent({ url, token: "" });
    assert.equal(refused.ok, false);
    assert.equal(!refused.ok && refused.code, "UNAUTHORIZED");
    const wrong = await printViaAgent({ url, token: "nope" }, MAC, rowsOf(1), 1, 93);
    assert.equal(!wrong.ok && wrong.code, "UNAUTHORIZED");
    const right = await printViaAgent({ url, token: "s3cret" }, MAC, rowsOf(1), 1, 93);
    assert.equal(right.ok, true);
  } finally {
    await close(server);
  }
});

test("a refused connection is a clear error at once", async () => {
  const server = createAgentServer({ driver: fakeDriver().driver, log: () => {} });
  const url = await listen(server);
  await close(server); // the port is now closed
  const started = Date.now();
  const result = await printViaAgent({ url, token: "" }, MAC, rowsOf(1), 1, 93);
  assert.equal(!result.ok && result.code, "AGENT_UNREACHABLE");
  assert.match(!result.ok ? result.message : "", /does not answer/);
  assert.ok(Date.now() - started < 1500);
});

test("a silent host (kiosk off, packets dropped) gives up after the probe timeout, not the print budget", async () => {
  // Accepts the TCP connection and never answers: what a host that is gone
  // looks like from fetch's side once ARP is cached.
  const sockets = new Set<import("node:net").Socket>();
  const silent = createTcpServer((s) => { sockets.add(s); });
  await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
  try {
    const started = Date.now();
    const result = await printViaAgent({ url, token: "" }, MAC, rowsOf(1), 1, 93);
    const took = Date.now() - started;
    assert.equal(!result.ok && result.code, "AGENT_UNREACHABLE");
    assert.ok(took >= PROBE_TIMEOUT_MS - 100 && took < PROBE_TIMEOUT_MS + 1500, `took ${took} ms`);
  } finally {
    for (const s of sockets) s.destroy();
    await close(silent);
  }
});

test("one job at a time on the agent", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const { driver } = fakeDriver({ print: async (_m, _r, lines) => { await gate; return { lines, completed: true }; } });
  const server = createAgentServer({ driver, log: () => {} });
  const url = await listen(server);
  try {
    const first = printViaAgent({ url, token: "" }, MAC, rowsOf(1), 1, 93);
    await new Promise((r) => setTimeout(r, 100));
    const second = await printViaAgent({ url, token: "" }, MAC, rowsOf(1), 1, 93);
    assert.equal(!second.ok && second.code, "BUSY");
    release();
    assert.equal((await first).ok, true);
  } finally {
    await close(server);
  }
});

test("driver failures and bad jobs come back as results, not hangs", async () => {
  const { driver } = fakeDriver({ print: async () => { throw new Error("not advertising: the printer is asleep or off"); } });
  const server = createAgentServer({ driver, log: () => {} });
  const url = await listen(server);
  try {
    const failed = await printViaAgent({ url, token: "" }, MAC, rowsOf(1), 1, 93);
    assert.equal(!failed.ok && failed.code, "PRINT_FAILED");
    assert.match(!failed.ok ? failed.message : "", /asleep/);
    const short = await fetch(`${url}/print`, { method: "POST", body: JSON.stringify({ mac: MAC, intensity: 93, lines: 2, rows: Buffer.alloc(48).toString("base64") }) });
    assert.equal(short.status, 400);
    const badMac = await fetch(`${url}/status`, { method: "POST", body: JSON.stringify({ mac: "nope" }) });
    assert.equal(badMac.status, 400);
  } finally {
    await close(server);
  }
});

test("with a print host set, printTest renders here and prints through the agent", async () => {
  const { driver, jobs } = fakeDriver();
  const server = createAgentServer({ driver, version: "abc1234", log: () => {} });
  const url = await listen(server);
  const dir = mkdtempSync(join(tmpdir(), "bm-agent-"));
  const db = openDatabase(join(dir, "archive.db"));
  try {
    assert.throws(() => updatePrinterSettings(db, { host: "http://" }), /not a host/);
    updatePrinterSettings(db, { mac: MAC.toLowerCase(), host: url.replace("http://", ""), intensity: 120 });
    assert.equal(printerSettings(db).host, url.replace("http://", ""));
    const reach = await printerReach(db);
    assert.deepEqual(reach, { via: "agent", url, reachable: true, bluetooth: true, version: "abc1234", message: null });

    const result = await printTest(db);
    assert.equal(result.ok, true);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].mac, MAC);
    assert.equal(jobs[0].intensity, 120);
    assert.equal(jobs[0].rows.length, jobs[0].lines * 48);
    assert.ok(jobs[0].rows.some((b) => b !== 0), "the receipt has ink");
  } finally {
    await close(server);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
