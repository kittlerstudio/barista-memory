import type { DatabaseSync } from "node:sqlite";
import { getSetting, setSetting } from "./settings.js";

/**
 * The café's price list, for the kiosk's "what was it?" before a print: the
 * drink and its count go on that one receipt with a total. Nothing about the
 * order is stored — the receipt is the only place it exists.
 */

export interface PriceItem {
  name: string;
  price: number;
}

export interface PriceList {
  currency: string;
  items: PriceItem[];
}

export interface OrderLine extends PriceItem {
  qty: number;
  amount: number;
}

export interface Order {
  lines: OrderLine[];
  total: number;
  currency: string;
}

/** What a list nobody has saved yet holds; saving an empty list turns the picker off. */
export const DEFAULT_PRICE_LIST: PriceList = {
  currency: "Kč",
  items: [
    { name: "Espresso", price: 55 },
    { name: "Doppio", price: 65 },
    { name: "Lungo", price: 60 },
    { name: "Americano", price: 65 },
    { name: "Cortado", price: 70 },
    { name: "Cappuccino", price: 75 },
    { name: "Flat white", price: 85 },
    { name: "Latte", price: 85 },
  ],
};

const MAX_ITEMS = 24;
const MAX_QTY = 20;
const KEY = "price_list";

export function priceList(db: DatabaseSync): PriceList {
  const raw = getSetting(db, KEY, "");
  if (!raw) return structuredClone(DEFAULT_PRICE_LIST);
  try {
    return normalise(JSON.parse(raw));
  } catch {
    // A hand-edited value the UI cannot read must not take printing down.
    return structuredClone(DEFAULT_PRICE_LIST);
  }
}

/** Replaces the whole list; throws on anything a receipt could not show. */
export function updatePriceList(db: DatabaseSync, input: unknown): PriceList {
  const list = normalise(input);
  // Stored even when empty: an absent key means "never set" and gives the defaults.
  setSetting(db, KEY, JSON.stringify(list));
  return list;
}

function normalise(input: unknown): PriceList {
  const v = (input ?? {}) as { currency?: unknown; items?: unknown };
  const currency = String(v.currency ?? DEFAULT_PRICE_LIST.currency).trim().slice(0, 6);
  if (!Array.isArray(v.items)) throw new Error("items must be a list");
  if (v.items.length > MAX_ITEMS) throw new Error(`at most ${MAX_ITEMS} drinks`);
  const seen = new Set<string>();
  const items = v.items.map((raw, i) => {
    const item = (raw ?? {}) as { name?: unknown; price?: unknown };
    const name = String(item.name ?? "").trim().slice(0, 40);
    const price = Number(item.price);
    if (!name) throw new Error(`drink ${i + 1} has no name`);
    if (!Number.isFinite(price) || price < 0) throw new Error(`${name}: price must be a number, 0 or more`);
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error(`${name} is listed twice`);
    seen.add(key);
    return { name, price: Math.round(price * 100) / 100 };
  });
  return { currency, items };
}

/**
 * Prices what the kiosk asked for against the list as it stands now, so a
 * page loaded before a price change cannot print the old price. Null when
 * nothing was ordered: that is the plain receipt.
 */
export function priceOrder(db: DatabaseSync, request: unknown): Order | null {
  if (request == null) return null;
  if (!Array.isArray(request)) throw new Error("order must be a list");
  const list = priceList(db);
  const counts = new Map<string, number>();
  for (const raw of request) {
    const line = (raw ?? {}) as { name?: unknown; qty?: unknown };
    const name = String(line.name ?? "").trim();
    const qty = Number(line.qty ?? 1);
    if (!Number.isInteger(qty) || qty < 0 || qty > MAX_QTY) throw new Error(`${name}: quantity must be 0–${MAX_QTY}`);
    const item = list.items.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!item) throw new Error(`${name || "(no name)"} is not on the price list`);
    counts.set(item.name, (counts.get(item.name) ?? 0) + qty);
  }
  // In the list's order, not the order of the taps.
  const lines = list.items
    .filter((x) => (counts.get(x.name) ?? 0) > 0)
    .map((x) => {
      const qty = counts.get(x.name)!;
      return { ...x, qty, amount: Math.round(x.price * qty * 100) / 100 };
    });
  if (!lines.length) return null;
  const total = Math.round(lines.reduce((sum, l) => sum + l.amount, 0) * 100) / 100;
  return { lines, total, currency: list.currency };
}

/** "75 Kč", "4,50 €"; whole amounts without decimals. */
export function formatMoney(amount: number, currency: string, lang: "cs" | "en"): string {
  const whole = Number.isInteger(amount);
  const n = amount.toLocaleString(lang === "cs" ? "cs-CZ" : "en-GB", { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 });
  return currency ? `${n} ${currency}` : n;
}
