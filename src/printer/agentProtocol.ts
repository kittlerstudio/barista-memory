/**
 * What the server and the print agent agree on. The agent runs on a small
 * Pi next to the printer (the server may be rooms away, out of Bluetooth
 * range); the server keeps rendering and sends the finished rows. Plain
 * JSON over HTTP, so `curl` can test either side.
 *
 *   GET  /health            → AgentHealth
 *   POST /print  PrintJob   → AgentPrintResult
 *   POST /status {mac}      → { ok: true, status } | AgentError
 *   POST /scan   {seconds}  → { bluetooth, devices }
 *
 * With a token configured on the agent every request needs
 * `Authorization: Bearer <token>`.
 */

export const DEFAULT_AGENT_PORT = 8093;
export const AGENT_NAME = "barista-print-agent";

export interface AgentHealth {
  agent: typeof AGENT_NAME;
  version: string;
  bluetooth: boolean;
  busy: boolean;
}

export interface PrintJob {
  mac: string;
  intensity: number;
  /** Number of 384-dot lines in `rows`. */
  lines: number;
  /** Packed 1 bpp rows, 48 bytes per line, base64. */
  rows: string;
}

export type AgentErrorCode = "BAD_REQUEST" | "UNAUTHORIZED" | "NO_BLUETOOTH" | "BUSY" | "PRINT_FAILED" | "UNREACHABLE";
export interface AgentError { ok: false; code: AgentErrorCode; message: string }
export type AgentPrintResult = { ok: true; lines: number; completed: boolean } | AgentError;

export const MAC_PATTERN = /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/;

/**
 * "192.168.1.113", "kiosk:8093" or "http://kiosk:8093/" → a base URL, the
 * port defaulting to the agent's. Empty means "print locally": null.
 */
export function agentBaseUrl(host: string): string | null {
  const trimmed = host.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
  } catch {
    throw new Error(`print host "${host}" is not a host name or URL`);
  }
  if (!url.port) url.port = String(DEFAULT_AGENT_PORT);
  return url.origin;
}
