import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { AGENT_NAME, DEFAULT_AGENT_PORT, MAC_PATTERN, type AgentError, type AgentHealth, type AgentPrintResult, type PrintJob } from "./agentProtocol.js";
import { bluezDriver, type PrinterDriver } from "./link.js";

/**
 * The print agent: a small HTTP service on the Pi that sits next to the
 * printer. It holds no state beyond "a print is running" and renders
 * nothing — the server sends finished rows — so it needs only Node and
 * dbus-next, which matters on a Pi Zero 2 W that also runs the kiosk's
 * browser in 415 MB.
 *
 * Run: `node dist/printer/agent.js` with PRINT_AGENT_PORT (8093),
 * PRINT_AGENT_BIND (0.0.0.0) and PRINT_AGENT_TOKEN (unset = no auth).
 */

/** The largest job body accepted: 10 000 lines is ~640 KB of base64. */
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_LINES = 10_000;
const ROW_BYTES = 48;
const HEALTH_BLUETOOTH_MS = 1200;

export interface AgentOptions {
  driver?: PrinterDriver;
  token?: string;
  version?: string;
  log?: (line: string) => void;
}

class HttpError extends Error {
  constructor(readonly status: number, readonly body: AgentError) { super(body.message); }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, { ok: false, code: "BAD_REQUEST", message: "request body too large" });
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
  } catch { /* fall through */ }
  throw new HttpError(400, { ok: false, code: "BAD_REQUEST", message: "body is not a JSON object" });
}

function bad(message: string): HttpError {
  return new HttpError(400, { ok: false, code: "BAD_REQUEST", message });
}

function macOf(body: Record<string, unknown>): string {
  const given = typeof body.mac === "string" ? body.mac : "";
  const mac = given.trim().toUpperCase();
  if (!MAC_PATTERN.test(mac)) throw bad(`mac must look like 48:0F:57:00:00:00, got "${given}"`);
  return mac;
}

function jobOf(body: Record<string, unknown>): { mac: string; rows: Uint8Array; lines: number; intensity: number } {
  const job = body as Partial<PrintJob>;
  const mac = macOf(body);
  const lines = Number(job.lines);
  if (!Number.isInteger(lines) || lines < 1 || lines > MAX_LINES) throw bad(`lines must be 1–${MAX_LINES}`);
  const intensity = Number(job.intensity);
  if (!Number.isFinite(intensity) || intensity < 0 || intensity > 255) throw bad("intensity must be 0–255");
  const rows = Buffer.from(String(job.rows ?? ""), "base64");
  if (rows.length !== lines * ROW_BYTES) throw bad(`rows hold ${rows.length} bytes, ${lines} lines need ${lines * ROW_BYTES}`);
  return { mac, rows: new Uint8Array(rows.buffer, rows.byteOffset, rows.length), lines, intensity: Math.round(intensity) };
}

function authorized(req: IncomingMessage, token: string): boolean {
  if (!token) return true;
  const given = Buffer.from(String(req.headers.authorization ?? ""));
  const wanted = Buffer.from(`Bearer ${token}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

export function createAgentServer(options: AgentOptions = {}): Server {
  const driver = options.driver ?? bluezDriver;
  const token = options.token ?? "";
  const version = options.version ?? "dev";
  const log = options.log ?? ((line: string) => console.log(line));
  // One job at a time, status checks and scans included: they all hold the
  // one radio, and a second Connect() while one is pending gets InProgress.
  let busy = false;

  const exclusive = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
    if (busy) throw new HttpError(409, { ok: false, code: "BUSY", message: "the print agent is busy with another job" });
    busy = true;
    try {
      if (!(await driver.available())) throw new HttpError(503, { ok: false, code: "NO_BLUETOOTH", message: "the print agent's host has no Bluetooth adapter reachable over D-Bus" });
      return await fn();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      log(`${what} failed: ${message}`);
      throw new HttpError(502, { ok: false, code: what === "status" ? "UNREACHABLE" : "PRINT_FAILED", message });
    } finally {
      busy = false;
    }
  };

  const health = async (): Promise<AgentHealth> => {
    // Bounded well inside the server's probe timeout: a hung D-Bus must
    // read as "no Bluetooth", not as an agent that does not answer.
    const bluetooth = await Promise.race([driver.available().catch(() => false), new Promise<boolean>((r) => { setTimeout(r, HEALTH_BLUETOOTH_MS, false).unref(); })]);
    return { agent: AGENT_NAME, version, bluetooth, busy };
  };

  const print = async (req: IncomingMessage): Promise<AgentPrintResult> => {
    const job = jobOf(await readJson(req));
    const started = Date.now();
    log(`print ${job.lines} lines to ${job.mac}`);
    const result = await exclusive("print", () => driver.print(job.mac, job.rows, job.lines, job.intensity));
    const unconfirmed = result.completed ? "" : " (completion not confirmed)";
    log(`printed ${result.lines} lines in ${((Date.now() - started) / 1000).toFixed(1)} s${unconfirmed}`);
    return { ok: true, ...result };
  };

  const routes: Record<string, (req: IncomingMessage) => Promise<unknown>> = {
    "GET /health": () => health(),
    "POST /print": print,
    // One attempt, as on the server: this answers a button in the UI.
    "POST /status": async (req) => {
      const mac = macOf(await readJson(req));
      return { ok: true, status: await exclusive("status", () => driver.status(mac, 1)) };
    },
    "POST /scan": async (req) => {
      const seconds = Math.max(1, Math.min(30, Number((await readJson(req)).seconds) || 8));
      return { bluetooth: true, devices: await exclusive("scan", () => driver.scan(seconds)) };
    },
  };

  return createServer(async (req, res) => {
    try {
      if (!authorized(req, token)) throw new HttpError(401, { ok: false, code: "UNAUTHORIZED", message: "missing or wrong bearer token" });
      const key = `${req.method} ${(req.url ?? "/").split("?")[0]}`;
      const handler = routes[key];
      if (!handler) return send(res, 404, { ok: false, code: "BAD_REQUEST", message: `no ${key}` });
      send(res, 200, await handler(req));
    } catch (error) {
      if (error instanceof HttpError) return send(res, error.status, error.body);
      send(res, 500, { ok: false, code: "PRINT_FAILED", message: error instanceof Error ? error.message : String(error) });
    }
  });
}

function readVersion(): string {
  // Written by deploy/print-agent/deploy.sh next to the bundle: the commit
  // the files were built from, so what runs on the kiosk has a name.
  try { return readFileSync(new URL("../VERSION", import.meta.url), "utf8").trim() || "dev"; } catch { return "dev"; }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PRINT_AGENT_PORT ?? DEFAULT_AGENT_PORT);
  const bind = process.env.PRINT_AGENT_BIND ?? "0.0.0.0";
  const token = process.env.PRINT_AGENT_TOKEN ?? "";
  const version = readVersion();
  const server = createAgentServer({ token, version });
  server.listen(port, bind, () => console.log(`${AGENT_NAME} ${version} on ${bind}:${port}${token ? " (token required)" : ""}`));
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
