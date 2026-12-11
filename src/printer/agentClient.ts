import { AGENT_NAME, type AgentErrorCode, type AgentHealth, type AgentPrintResult, type PrintJob } from "./agentProtocol.js";
import type { FoundDevice } from "./bluez.js";
import type { PrinterStatus } from "./mxw01.js";

/**
 * The server's side of the print agent. Every call first asks /health with a
 * short timeout: a kiosk that is off or asleep does not refuse, it is
 * silent (like the espresso machine), and a print that waited out its full
 * budget against it would hang the UI button for minutes. Only an agent
 * that just answered gets the long timeout a real print needs.
 */

/** A healthy agent answers in milliseconds on the LAN; Wi-Fi power save adds a few hundred. */
export const PROBE_TIMEOUT_MS = 2500;
/**
 * Worst case of a print on the agent: three connect attempts of up to
 * 8 s scan + 45 s connect each, then ~15 ms a line and the completion wait.
 * Under undici's own 300 s headers timeout, so ours is the one that fires.
 */
const PRINT_TIMEOUT_MS = 280_000;
/** One connect attempt plus the status round trip. */
const STATUS_TIMEOUT_MS = 90_000;

export interface AgentTarget { url: string; token: string }
export type ClientError = { ok: false; code: AgentErrorCode | "AGENT_UNREACHABLE"; message: string };

function headers(target: AgentTarget): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (target.token) h.Authorization = `Bearer ${target.token}`;
  return h;
}

function reason(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "no answer";
    const code = (error.cause as { code?: string } | undefined)?.code;
    if (code) return code;
    return error.message;
  }
  return String(error);
}

async function call<T>(target: AgentTarget, method: "GET" | "POST", path: string, body: unknown, timeoutMs: number): Promise<{ status: number; body: T }> {
  const res = await fetch(target.url + path, {
    method,
    headers: headers(target),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) as T };
  } catch {
    throw new Error(`${target.url} answered HTTP ${res.status} with something that is not the print agent`);
  }
}

export type ProbeResult = { ok: true; health: AgentHealth } | ClientError;

export async function probeAgent(target: AgentTarget, timeoutMs = PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  let reply: { status: number; body: AgentHealth | ClientError };
  try {
    reply = await call<AgentHealth | ClientError>(target, "GET", "/health", undefined, timeoutMs);
  } catch (error) {
    return { ok: false, code: "AGENT_UNREACHABLE", message: `Print agent at ${target.url} does not answer (${reason(error)}): is the kiosk on and barista-print-agent running?` };
  }
  if (reply.status === 401) return { ok: false, code: "UNAUTHORIZED", message: `Print agent at ${target.url} refused the token: GAGGIMATE_PRINT_AGENT_TOKEN must match the agent's PRINT_AGENT_TOKEN` };
  const health = reply.body as AgentHealth;
  if (reply.status !== 200 || health.agent !== AGENT_NAME) return { ok: false, code: "AGENT_UNREACHABLE", message: `${target.url} is not a barista print agent (HTTP ${reply.status})` };
  return { ok: true, health };
}

/** Probe, then refuse early on what the probe already tells: no Bluetooth there. */
async function ready(target: AgentTarget): Promise<ClientError | null> {
  const probe = await probeAgent(target);
  if (!probe.ok) return probe;
  if (!probe.health.bluetooth) return { ok: false, code: "NO_BLUETOOTH", message: `Print agent at ${target.url} has no Bluetooth adapter reachable (BlueZ over D-Bus)` };
  if (probe.health.busy) return { ok: false, code: "BUSY", message: `Print agent at ${target.url} is busy with another job` };
  return null;
}

async function job<T extends { ok: boolean }>(target: AgentTarget, path: string, body: unknown, timeoutMs: number): Promise<T | ClientError> {
  const refused = await ready(target);
  if (refused) return refused;
  try {
    return (await call<T | ClientError>(target, "POST", path, body, timeoutMs)).body;
  } catch (error) {
    // It answered the probe a moment ago, so this is the link dropping
    // mid-job (kiosk Wi-Fi) or a job that outran the budget.
    return { ok: false, code: "PRINT_FAILED", message: `Print agent at ${target.url} stopped answering during the job (${reason(error)})` };
  }
}

export function printViaAgent(target: AgentTarget, mac: string, rows: Uint8Array, lines: number, intensity: number): Promise<AgentPrintResult | ClientError> {
  const body: PrintJob = { mac, intensity, lines, rows: Buffer.from(rows.buffer, rows.byteOffset, rows.byteLength).toString("base64") };
  return job<AgentPrintResult>(target, "/print", body, PRINT_TIMEOUT_MS);
}

export function statusViaAgent(target: AgentTarget, mac: string): Promise<{ ok: true; status: PrinterStatus } | ClientError> {
  return job<{ ok: true; status: PrinterStatus }>(target, "/status", { mac }, STATUS_TIMEOUT_MS);
}

export async function scanViaAgent(target: AgentTarget, seconds: number): Promise<{ ok: true; bluetooth: boolean; devices: FoundDevice[] } | ClientError> {
  const probe = await probeAgent(target);
  if (!probe.ok) return probe;
  if (!probe.health.bluetooth) return { ok: true, bluetooth: false, devices: [] };
  try {
    const reply = await call<{ bluetooth: boolean; devices: FoundDevice[] } | ClientError>(target, "POST", "/scan", { seconds }, seconds * 1000 + 20_000);
    if ("ok" in reply.body && reply.body.ok === false) return reply.body;
    const found = reply.body as { bluetooth: boolean; devices: FoundDevice[] };
    return { ok: true, bluetooth: found.bluetooth, devices: found.devices };
  } catch (error) {
    return { ok: false, code: "UNREACHABLE", message: `Print agent at ${target.url} stopped answering during the scan (${reason(error)})` };
  }
}
