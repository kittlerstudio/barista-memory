import type { DatabaseSync } from "node:sqlite";
import { config } from "../config.js";
import { getSetting, setSetting } from "../settings.js";
import { renderShotReceipt, renderTestReceipt, receiptOptions, type Receipt, type ReceiptOptions } from "../receipt.js";
import type { Order } from "../priceList.js";
import { getCaption } from "../captions.js";
import { bluetoothAvailable, type FoundDevice } from "./bluez.js";
import { packRows, DEFAULT_INTENSITY, type PrinterStatus } from "./mxw01.js";
import { bluezDriver } from "./link.js";
import { agentBaseUrl } from "./agentProtocol.js";
import { printViaAgent, statusViaAgent, scanViaAgent, probeAgent, type AgentTarget } from "./agentClient.js";

/**
 * The receipt printer as the rest of the code sees it: settings, one print
 * at a time, and a status line. The transport is BlueZ over D-Bus — this
 * host's own, or, with a print host set, the one on the print agent's host
 * (`agent.ts`), for a printer out of this server's Bluetooth range. Every
 * caller (the daemon's auto-print, the web UI, the kiosk, the CLI, the MCP)
 * comes through here, so all of them follow the setting. Without Bluetooth
 * it says so instead of failing obscurely.
 */

export interface PrinterSettings {
  mac: string;
  /** Print agent to send jobs to, e.g. "192.168.1.113"; empty = this host's Bluetooth. */
  host: string;
  print_each_shot: boolean;
  intensity: number;
  lang: "cs" | "en";
  receipt: ReceiptOptions;
}

export function printerSettings(db: DatabaseSync): PrinterSettings {
  return {
    mac: getSetting(db, "printer_mac", config.printerMac).toUpperCase(),
    host: getSetting(db, "printer_host", config.printHost),
    print_each_shot: getSetting(db, "print_each_shot", "0") === "1",
    intensity: Number(getSetting(db, "print_intensity", String(DEFAULT_INTENSITY))),
    lang: (getSetting(db, "receipt_lang", config.lang) === "cs" ? "cs" : "en"),
    receipt: receiptOptions(db),
  };
}

type SettingsChange = Partial<{
  mac: string | null; host: string | null; print_each_shot: boolean; intensity: number; lang: string;
  cafe_name: string; cafe_tagline: string; thanks: string; greetings: string; web_url: string; show_chart: boolean; show_qr: boolean; auto_caption: boolean;
  show_flags: boolean; show_advice: boolean; show_maintenance: boolean;
}>;

export function updatePrinterSettings(db: DatabaseSync, change: SettingsChange): PrinterSettings {
  const text = (key: string, value: string | undefined) => { if (value !== undefined) setSetting(db, key, value.trim() || null); };
  text("cafe_name", change.cafe_name);
  text("cafe_tagline", change.cafe_tagline);
  text("receipt_thanks", change.thanks);
  text("receipt_greetings", change.greetings);
  text("web_url", change.web_url);
  if (change.show_chart !== undefined) setSetting(db, "receipt_chart", change.show_chart ? "1" : "0");
  if (change.show_qr !== undefined) setSetting(db, "receipt_qr", change.show_qr ? "1" : "0");
  if (change.auto_caption !== undefined) setSetting(db, "receipt_auto_caption", change.auto_caption ? "1" : "0");
  if (change.show_flags !== undefined) setSetting(db, "receipt_flags", change.show_flags ? "1" : "0");
  if (change.show_advice !== undefined) setSetting(db, "receipt_advice", change.show_advice ? "1" : "0");
  if (change.show_maintenance !== undefined) setSetting(db, "receipt_maintenance", change.show_maintenance ? "1" : "0");
  if (change.mac !== undefined) setSetting(db, "printer_mac", change.mac ? change.mac.trim().toUpperCase() : null);
  if (change.host !== undefined) {
    // Refuse a value that is not a host now, not at the next print.
    if (change.host) agentBaseUrl(change.host);
    setSetting(db, "printer_host", change.host ? change.host.trim() : null);
  }
  if (change.print_each_shot !== undefined) setSetting(db, "print_each_shot", change.print_each_shot ? "1" : "0");
  if (change.intensity !== undefined) setSetting(db, "print_intensity", String(Math.max(0, Math.min(255, Math.round(change.intensity)))));
  if (change.lang !== undefined) setSetting(db, "receipt_lang", change.lang === "cs" ? "cs" : "en");
  return printerSettings(db);
}

export type PrintResult =
  | { ok: true; lines: number; completed: boolean }
  | { ok: false; code: "NO_PRINTER" | "NO_BLUETOOTH" | "BUSY" | "NOT_FOUND" | "PRINT_FAILED" | "AGENT_UNREACHABLE" | "UNAUTHORIZED" | "BAD_REQUEST" | "UNREACHABLE"; message: string };

let busy = false;

/** The print agent to use, or null for this host's own Bluetooth. */
function agentTarget(settings: PrinterSettings): AgentTarget | null {
  const url = agentBaseUrl(settings.host);
  return url ? { url, token: config.printAgentToken } : null;
}

async function printReceipt(db: DatabaseSync, receipt: Receipt): Promise<PrintResult> {
  const settings = printerSettings(db);
  if (!settings.mac) return { ok: false, code: "NO_PRINTER", message: "No printer address set" };
  if (busy) return { ok: false, code: "BUSY", message: "A print is already running" };
  busy = true;
  try {
    const rows = packRows(receipt.raster.black, receipt.raster.width, receipt.raster.height);
    const agent = agentTarget(settings);
    if (agent) {
      const result = await printViaAgent(agent, settings.mac, rows, receipt.raster.height, settings.intensity);
      if (!result.ok) console.error(`printer: via ${agent.url}: ${result.message}`);
      return result;
    }
    if (!(await bluetoothAvailable())) return { ok: false, code: "NO_BLUETOOTH", message: "No Bluetooth adapter reachable (BlueZ over D-Bus)" };
    return { ok: true, ...(await bluezDriver.print(settings.mac, rows, receipt.raster.height, settings.intensity)) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Into the service log too: an add-on user sees that, not the API reply.
    console.error(`printer: ${settings.mac}: ${message}`);
    return { ok: false, code: "PRINT_FAILED", message };
  } finally {
    busy = false;
  }
}

export async function printShot(db: DatabaseSync, shotId: number, order: Order | null = null): Promise<PrintResult> {
  // The closing line from Claude, when it is wanted and the daemon has not
  // written it yet: a print by hand can come before the archive pass that
  // would have. Bounded, and a miss prints the built-in line.
  if (receiptOptions(db).auto_caption && !getCaption(db, shotId)) {
    // Imported here, not at the top: caption.ts reads the printer settings, so a static import is a cycle.
    const { suggestCaption, PRINT_CAPTION_TIMEOUT_MS } = await import("../assistant/caption.js");
    const { assistantEnabled } = await import("../assistant/chat.js");
    if (assistantEnabled()) {
      const result = await suggestCaption(db, shotId, { timeoutMs: PRINT_CAPTION_TIMEOUT_MS });
      if (!result.ok) console.log(`no caption for shot ${shotId}: ${result.message}`);
    }
  }
  const receipt = await renderShotReceipt(db, shotId, printerSettings(db).lang, order);
  if (!receipt) return { ok: false, code: "NOT_FOUND", message: `No archived shot ${shotId}` };
  return printReceipt(db, receipt);
}

export async function printTest(db: DatabaseSync): Promise<PrintResult> {
  return printReceipt(db, await renderTestReceipt(printerSettings(db).lang, db));
}

export async function printerStatus(db: DatabaseSync): Promise<{ ok: true; status: PrinterStatus } | { ok: false; code: string; message: string }> {
  const settings = printerSettings(db);
  if (!settings.mac) return { ok: false, code: "NO_PRINTER", message: "No printer address set" };
  if (busy) return { ok: false, code: "BUSY", message: "A print is running" };
  busy = true;
  try {
    const agent = agentTarget(settings);
    if (agent) return await statusViaAgent(agent, settings.mac);
    if (!(await bluetoothAvailable())) return { ok: false, code: "NO_BLUETOOTH", message: "No Bluetooth adapter reachable" };
    // One attempt: this answers a button in the UI, which must come back
    // within the ingress proxy's patience; printing itself keeps retrying.
    return { ok: true, status: await bluezDriver.status(settings.mac, 1) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`printer: ${settings.mac}: ${message}`);
    return { ok: false, code: "UNREACHABLE", message };
  } finally {
    busy = false;
  }
}

/** Nearby Bluetooth devices, printers first — seen from wherever the printer is driven. */
export async function findPrinters(db: DatabaseSync, seconds = 8): Promise<{ bluetooth: boolean; devices: FoundDevice[]; message?: string }> {
  const agent = agentTarget(printerSettings(db));
  if (agent) {
    const found = await scanViaAgent(agent, seconds);
    return found.ok ? { bluetooth: found.bluetooth, devices: found.devices } : { bluetooth: false, devices: [], message: found.message };
  }
  if (!(await bluetoothAvailable())) return { bluetooth: false, devices: [] };
  return { bluetooth: true, devices: await bluezDriver.scan(seconds) };
}

export type PrinterReach =
  | { via: "local"; bluetooth: boolean }
  | { via: "agent"; url: string; reachable: boolean; bluetooth: boolean; version: string | null; message: string | null };

/** Where jobs go and whether that end has Bluetooth, for the settings page. */
export async function printerReach(db: DatabaseSync): Promise<PrinterReach> {
  let agent: AgentTarget | null;
  try { agent = agentTarget(printerSettings(db)); } catch (error) {
    return { via: "agent", url: printerSettings(db).host, reachable: false, bluetooth: false, version: null, message: error instanceof Error ? error.message : String(error) };
  }
  if (!agent) return { via: "local", bluetooth: await bluetoothAvailable() };
  const probe = await probeAgent(agent);
  return probe.ok
    ? { via: "agent", url: agent.url, reachable: true, bluetooth: probe.health.bluetooth, version: probe.health.version, message: null }
    : { via: "agent", url: agent.url, reachable: false, bluetooth: false, version: null, message: probe.message };
}
