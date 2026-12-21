import type { DatabaseSync } from "node:sqlite";
import { currentSetup, transaction, type SetupRow } from "./db/db.js";
import { getCoffee, type CoffeeRow } from "./coffees.js";
import { latestRoastDate, recordSetup, type SetupChange } from "./setups.js";

/**
 * Stock of a bag, and pouring more of the same coffee into it.
 *
 * A refill is an event, never a stored total: the stock is replayed from the
 * weighings, refills and doses on every read. A shot pulled before the refill
 * but archived after it therefore still comes off, and undoing a refill is
 * deleting its row.
 */

/** More than this at once is a typo, not a purchase. */
export const MAX_REFILL_G = 5000;

export interface RefillRow {
  id: number;
  coffee_id: number;
  /** The bag the beans are in from the refill on. */
  roast_date: string | null;
  /** The bag they were poured into; differs when the refill brought a new roast date. */
  from_roast_date: string | null;
  added_g: number;
  added_at: number;
  /** The period opened for the new roast date; null when none was needed. */
  setup_id: number | null;
}

/** A refill that cannot be made or undone; `status` is the HTTP one. */
export class RefillError extends Error {
  constructor(readonly code: "COFFEE_NOT_FOUND" | "REFILL_NOT_FOUND" | "UNDO_CLOSED" | "ROAST_DATE_USED" | "INVALID", message: string) {
    super(message);
  }
  get status(): number {
    if (this.code === "UNDO_CLOSED") return 409;
    return this.code.endsWith("_NOT_FOUND") ? 404 : 400;
  }
}

interface Weighing { roast_date: string | null; measured_g: number; measured_at: number }
interface Dose { roast_date: string | null; started_at: number; dose_g: number | null }

export interface StockLedger {
  refills: RefillRow[];
  /** Grams left in the bag now; null when nothing says how much there was. */
  remaining(roastDate: string | null): number | null;
}

export function stockLedger(db: DatabaseSync, coffee: CoffeeRow): StockLedger {
  const refills = db
    .prepare("SELECT * FROM stock_refills WHERE coffee_id = ? ORDER BY added_at, id")
    .all(coffee.id) as unknown as RefillRow[];
  const weighings = db
    .prepare("SELECT roast_date, measured_g, measured_at FROM stock_calibrations WHERE coffee_id = ? ORDER BY measured_at, id")
    .all(coffee.id) as unknown as Weighing[];
  const doses = db
    .prepare("SELECT roast_date, started_at, dose_g FROM shot_context WHERE coffee_id = ?")
    .all(coffee.id) as unknown as Dose[];

  /** The balance at `until`, seeing only the first `seen` refills. */
  const balanceAt = (roastDate: string | null, until: number, seen: number): number | null => {
    const steps: Array<{ at: number; apply: (balance: number | null) => number }> = [];
    for (const w of weighings) {
      if (w.roast_date === roastDate && w.measured_at <= until) steps.push({ at: w.measured_at, apply: () => w.measured_g });
    }
    for (const [i, r] of refills.slice(0, seen).entries()) {
      if (r.roast_date === roastDate) {
        const moved = r.from_roast_date !== roastDate;
        steps.push({
          at: r.added_at,
          // Under a new roast date the old bag's remainder comes along.
          apply: (balance) => ((moved ? balanceAt(r.from_roast_date, r.added_at, i) : balance) ?? 0) + r.added_g,
        });
      } else if (r.from_roast_date === roastDate) {
        steps.push({ at: r.added_at, apply: () => 0 });
      }
    }
    steps.sort((a, b) => a.at - b.at);

    const own = doses.filter((d) => d.roast_date === roastDate);
    const pour = (balance: number | null, after: number, upTo: number, first: boolean): number | null => {
      if (balance == null) return null;
      const between = own.filter((d) => d.started_at > after && d.started_at <= upTo);
      // From the nominal bag weight on, shots without any dose recorded leave
      // the remainder unknown rather than untouched.
      if (first && between.length > 0 && between.every((d) => d.dose_g == null)) return null;
      return Math.max(0, balance - between.reduce((sum, d) => sum + (d.dose_g ?? 0), 0));
    };
    let balance: number | null = coffee.bag_g;
    let at = -Infinity;
    for (const step of steps) {
      balance = step.apply(pour(balance, at, step.at, at === -Infinity));
      at = step.at;
    }
    return pour(balance, at, until, at === -Infinity);
  };

  return { refills, remaining: (roastDate) => balanceAt(roastDate, Infinity, refills.length) };
}

function everGround(db: DatabaseSync, coffeeId: number): boolean {
  return db.prepare("SELECT 1 FROM setups WHERE coffee_id = ? LIMIT 1").get(coffeeId) != null;
}

/** Whether nothing newer rests on this refill, so taking it back is still exact. */
function undoable(db: DatabaseSync, refill: RefillRow, refills: RefillRow[]): boolean {
  if (refills.at(-1)?.id !== refill.id) return false;
  return db
    .prepare("SELECT 1 FROM stock_calibrations WHERE coffee_id = ? AND roast_date IS ? AND measured_at > ? LIMIT 1")
    .get(refill.coffee_id, refill.roast_date, refill.added_at) == null;
}

export interface RefillState {
  /** The bag a refill would go to, and what is left in it. */
  roast_date: string | null;
  remaining_g: number | null;
  last: (RefillRow & { undoable: boolean }) | null;
}

/** What the refill form needs; null for a coffee never ground, which has no bag yet. */
export function refillState(db: DatabaseSync, coffee: CoffeeRow, now = Math.floor(Date.now() / 1000)): RefillState | null {
  if (!everGround(db, coffee.id)) return null;
  const ledger = stockLedger(db, coffee);
  const roastDate = latestRoastDate(db, coffee.id, now);
  const remaining = ledger.remaining(roastDate);
  const last = ledger.refills.at(-1);
  return {
    roast_date: roastDate,
    remaining_g: remaining != null ? Math.round(remaining * 10) / 10 : null,
    last: last ? { ...last, undoable: undoable(db, last, ledger.refills) } : null,
  };
}

/** A real calendar date, not in the future, or a RefillError. */
function checkRoastDate(value: unknown): string {
  const date = String(value).trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new RefillError("INVALID", "roast_date must be a date, YYYY-MM-DD");
  }
  // The container usually runs in UTC while the user may be up to 14 h ahead:
  // compare with the latest date it can be anywhere.
  if (date > new Date(Date.now() + 14 * 3_600_000).toISOString().slice(0, 10)) {
    throw new RefillError("INVALID", "roast_date is in the future");
  }
  return date;
}

/**
 * Add beans to the coffee's latest bag. With another roast date everything
 * left moves under it: a coffee in use gets a period saying so, any other
 * one picks the date up when it is next switched to (latestRoastDate).
 */
export function refillCoffee(
  db: DatabaseSync,
  coffeeId: number,
  input: { added_g?: unknown; roast_date?: unknown },
  at = Math.floor(Date.now() / 1000)
): RefillRow {
  if (!getCoffee(db, coffeeId)) throw new RefillError("COFFEE_NOT_FOUND", `No coffee with id ${coffeeId}`);
  const added = typeof input.added_g === "number" ? Math.round(input.added_g * 10) / 10 : Number.NaN;
  if (!(added > 0 && added <= MAX_REFILL_G)) {
    throw new RefillError("INVALID", `added_g must be a number above 0 and at most ${MAX_REFILL_G}`);
  }
  const wanted = input.roast_date == null || input.roast_date === "" ? null : checkRoastDate(input.roast_date);

  return transaction(db, () => {
    if (!everGround(db, coffeeId)) throw new RefillError("INVALID", "This coffee has not been ground yet: there is no bag to refill");
    const from = latestRoastDate(db, coffeeId, at);
    const to = wanted ?? from;
    let setupId: number | null = null;
    if (to !== from) {
      const used = db
        .prepare(
          `SELECT 1 FROM setups WHERE coffee_id = ? AND roast_date = ?
           UNION ALL SELECT 1 FROM stock_refills WHERE coffee_id = ? AND roast_date = ? LIMIT 1`
        )
        .get(coffeeId, to, coffeeId, to);
      if (used) throw new RefillError("ROAST_DATE_USED", `Another bag of this coffee already has the roast date ${to}`);
      if (currentSetup(db)?.coffee_id === coffeeId) setupId = recordSetup(db, { roast_date: to!, valid_from: at }).id;
    }
    const { lastInsertRowid } = db
      .prepare("INSERT INTO stock_refills (coffee_id, roast_date, from_roast_date, added_g, added_at, setup_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(coffeeId, to, from, added, at, setupId);
    return db.prepare("SELECT * FROM stock_refills WHERE id = ?").get(lastInsertRowid) as unknown as RefillRow;
  });
}

const SAME_PERIOD = ["coffee_id", "bean", "roaster", "roast_date", "grind_setting", "dose_g", "basket"] as const satisfies ReadonlyArray<keyof SetupChange & keyof SetupRow>;

/** Take the latest refill back, and with it the roast date it brought. */
export function undoRefill(db: DatabaseSync, coffeeId: number, refillId: number): void {
  transaction(db, () => {
    const refills = db.prepare("SELECT * FROM stock_refills WHERE coffee_id = ? ORDER BY added_at, id").all(coffeeId) as unknown as RefillRow[];
    const refill = refills.find((r) => r.id === refillId);
    if (!refill) throw new RefillError("REFILL_NOT_FOUND", "No such refill");
    if (!undoable(db, refill, refills)) throw new RefillError("UNDO_CLOSED", "Only the latest refill can be undone, and not after a newer weighing");
    db.prepare("DELETE FROM stock_refills WHERE id = ?").run(refillId);
    if (refill.roast_date === refill.from_roast_date) return;

    db.prepare("UPDATE setups SET roast_date = ? WHERE coffee_id = ? AND roast_date IS ? AND (valid_from >= ? OR id = ?)").run(
      refill.from_roast_date, coffeeId, refill.roast_date, refill.added_at, refill.setup_id
    );
    // The period opened for the date now repeats the one before it, unless its
    // grind or dose was corrected since; those corrections are kept.
    const own = db.prepare("SELECT * FROM setups WHERE id = ?").get(refill.setup_id) as unknown as SetupRow | undefined;
    if (!own || own.note) return;
    const before = db
      .prepare("SELECT * FROM setups WHERE valid_from < ? OR (valid_from = ? AND id < ?) ORDER BY valid_from DESC, id DESC LIMIT 1")
      .get(own.valid_from, own.valid_from, own.id) as unknown as SetupRow | undefined;
    if (before && SAME_PERIOD.every((field) => before[field] === own[field])) {
      db.prepare("DELETE FROM setups WHERE id = ?").run(own.id);
    }
  });
}
