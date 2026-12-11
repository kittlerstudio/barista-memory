import { connect, scan, bluetoothAvailable, type FoundDevice } from "./bluez.js";
import { Mxw01, CONTROL_UUID, DATA_UUID, NOTIFY_UUID, type PrinterStatus } from "./mxw01.js";

/**
 * The printer over this host's own BlueZ: connect, run one job, disconnect.
 * Both the server (no print host set) and the kiosk's print agent drive the
 * printer through this module, so there is one driver, not two that drift.
 * It imports nothing beyond the Bluetooth layer on purpose: the agent ships
 * these files alone, without the database or the config.
 */

export interface PrinterDriver {
  available(): Promise<boolean>;
  /** Packed 1 bpp rows, 48 bytes each. */
  print(mac: string, rows: Uint8Array, lines: number, intensity: number): Promise<{ lines: number; completed: boolean }>;
  status(mac: string, attempts?: number): Promise<PrinterStatus>;
  scan(seconds: number): Promise<FoundDevice[]>;
}

async function withPrinter<T>(mac: string, fn: (printer: Mxw01) => Promise<T>, attempts?: number): Promise<T> {
  const link = await connect(mac, attempts);
  try {
    const [control, data, notify] = await Promise.all([link.characteristic(CONTROL_UUID), link.characteristic(DATA_UUID), link.characteristic(NOTIFY_UUID)]);
    let handler: ((d: Uint8Array) => void) | null = null;
    const printer = new Mxw01({
      writeControl: (d) => control.write(d, false),
      writeData: (d) => data.write(d, false),
      onNotify: (h) => { handler = h; },
    });
    await notify.notify((d) => handler?.(d));
    return await fn(printer);
  } finally {
    await link.disconnect();
  }
}

/** Printers first, then everything else BlueZ saw. */
export async function scanPrintersFirst(seconds: number): Promise<FoundDevice[]> {
  const devices = await scan(seconds);
  return [...devices.filter((d) => d.printer_like), ...devices.filter((d) => !d.printer_like)];
}

export const bluezDriver: PrinterDriver = {
  available: bluetoothAvailable,
  print: (mac, rows, lines, intensity) => withPrinter(mac, (p) => p.print(rows, lines, intensity)),
  status: (mac, attempts) => withPrinter(mac, (p) => p.status(), attempts),
  scan: scanPrintersFirst,
};
