import type { DatabaseSync } from "node:sqlite";
import { currentSetup, transaction, type SetupRow } from "./db/db.js";
import { getCoffee, findOrCreateCoffee } from "./coffees.js";

export interface SetupChange {
  /** A coffee by id; null clears it. Wins over bean/roaster when both are given. */
  coffee_id?: number | null;
  bean?: string;
  roaster?: string;
  roast_date?: string;
  grind_setting?: string;
  dose_g?: number;
  basket?: string;
  note?: string;
  /** When the change took effect; defaults to now. */
  valid_from?: number;
}

const INHERITED = ["coffee_id", "bean", "roaster", "roast_date", "grind_setting", "dose_g", "basket"] as const;

/**
 * Fields that belong to the coffee rather than to the bench. Each coffee wants
 * its own grind (on a single-dose grinder alternating coffees is the normal
 * case), and its dose and roast date are its own too; the basket is equipment.
 */
const PER_COFFEE = ["grind_setting", "dose_g", "roast_date"] as const;

/**
 * The latest period, at or before `at`, in which this coffee was in use: where
 * it was left. Derived from the history rather than stored on the coffee, so a
 * correction of an old period (updateSetup) is what the next switch restores.
 */
export function lastSetupForCoffee(db: DatabaseSync, coffeeId: number, at: number): SetupRow | null {
  return (
    (db
      .prepare("SELECT * FROM setups WHERE coffee_id = ? AND valid_from <= ? ORDER BY valid_from DESC, id DESC LIMIT 1")
      .get(coffeeId, at) as unknown as SetupRow | undefined) ?? null
  );
}

/**
 * The roast date of the coffee's latest bag at `at`: that of its last period,
 * unless a refill made while the coffee was not in use brought a newer one,
 * which no period carries yet.
 */
export function latestRoastDate(db: DatabaseSync, coffeeId: number, at: number): string | null {
  const last = lastSetupForCoffee(db, coffeeId, at);
  if (currentSetup(db)?.id === last?.id) return last?.roast_date ?? null;
  const waiting = db
    .prepare(
      `SELECT roast_date FROM stock_refills
       WHERE coffee_id = ? AND roast_date IS NOT from_roast_date AND setup_id IS NULL AND added_at BETWEEN ? AND ?
       ORDER BY added_at DESC, id DESC LIMIT 1`
    )
    .get(coffeeId, last?.valid_from ?? 0, at) as { roast_date: string | null } | undefined;
  return waiting ? waiting.roast_date : last?.roast_date ?? null;
}

/**
 * Which coffee a change names, in all three ways it can: by id, by
 * bean/roaster text (the MCP tools and the controls panel speak text, and a
 * pair not seen before becomes a new coffee), or not at all (inherit).
 * Returns the id and the text to store beside it, kept in step so a period
 * reads the same with and without the join.
 */
function resolveCoffee(
  db: DatabaseSync,
  change: SetupChange,
  base: { coffee_id: number | null; bean: string | null; roaster: string | null } | null
): { coffee_id: number | null; bean: string | null; roaster: string | null } {
  if (change.coffee_id !== undefined) {
    if (change.coffee_id === null) return { coffee_id: null, bean: null, roaster: null };
    const coffee = getCoffee(db, change.coffee_id);
    if (!coffee) throw new Error(`No coffee with id ${change.coffee_id}`);
    return { coffee_id: coffee.id, bean: coffee.name, roaster: coffee.roaster };
  }
  if (change.bean === undefined && change.roaster === undefined) {
    return { coffee_id: base?.coffee_id ?? null, bean: base?.bean ?? null, roaster: base?.roaster ?? null };
  }
  const bean = (change.bean !== undefined ? change.bean : base?.bean)?.trim() || null;
  const roaster = (change.roaster !== undefined ? change.roaster : base?.roaster)?.trim() || null;
  if (!bean) return { coffee_id: null, bean: null, roaster };
  const coffee = findOrCreateCoffee(db, bean, roaster);
  return { coffee_id: coffee.id, bean: coffee.name, roaster: coffee.roaster };
}

/**
 * Open a new setup period, carrying forward everything the caller did not name.
 *
 * This is what makes the whole scheme worth using: changing the grind is one
 * field, and the beans, dose and basket stay as they were. Passing a field
 * explicitly as null clears it. The one exception is a switch to a coffee used
 * before: its grind, dose and roast date come from where it was left.
 */
export function recordSetup(db: DatabaseSync, change: SetupChange): SetupRow {
  const previous = currentSetup(db);
  const now = Math.floor(Date.now() / 1000);
  // Recorded as-is. An earlier version nudged a colliding valid_from forward by
  // a second, which put the new setup one second into the future and made it
  // invisible to "what is current" until that second passed — two quick changes
  // in a row showed the older one. Ties are broken by id instead, so the setup
  // recorded later wins without touching the clock.
  const validFrom = change.valid_from ?? now;

  const merged: Record<string, unknown> = {};
  for (const field of INHERITED) {
    const value = field in change ? (change as any)[field] : previous?.[field] ?? null;
    // Text fields, where a trailing space is easy to leave behind and would
    // split one value into two when grouping shots.
    merged[field] = typeof value === "string" ? value.trim() || null : value;
  }
  Object.assign(merged, resolveCoffee(db, change, previous));

  // Switching to a coffee used before brings back its own grind, dose and roast
  // date instead of the outgoing coffee's: inheriting those from the previous
  // period put the last coffee's grind on the next one. A field the caller
  // names still wins. A coffee never used before inherits as everything else
  // does — the grinder is where it is.
  if (merged.coffee_id != null && merged.coffee_id !== (previous?.coffee_id ?? null)) {
    const last = lastSetupForCoffee(db, merged.coffee_id as number, validFrom);
    if (last) {
      const left = { ...last, roast_date: latestRoastDate(db, last.coffee_id!, validFrom) };
      for (const field of PER_COFFEE) if (!(field in change)) merged[field] = left[field];
    }
  }

  // A change that changes nothing opens no period. The controls panel always
  // sends its current grind, so pressing the button twice — or pressing it for
  // a bean edit — must not litter the history with identical periods that a
  // later correction would then have to be applied to one by one.
  if (previous && change.note === undefined) {
    const unchanged = INHERITED.every((field) => merged[field] === previous[field]);
    if (unchanged) return previous;
  }

  const insert = () => db.prepare(
    `INSERT INTO setups (valid_from, coffee_id, bean, roaster, roast_date, grind_setting, dose_g, basket, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    validFrom,
    merged.coffee_id as number | null,
    merged.bean as string | null,
    merged.roaster as string | null,
    merged.roast_date as string | null,
    merged.grind_setting as string | null,
    merged.dose_g as number | null,
    merged.basket as string | null,
    change.note ?? null,
    now
  );
  const newest = () => db.prepare("SELECT * FROM setups ORDER BY id DESC LIMIT 1").get() as unknown as SetupRow;

  // A switch recorded late: a refill made since, while the archive still had
  // another coffee in use, brought a roast date this period is too early for.
  // It gets the period it would have opened had the switch been recorded.
  const missed =
    merged.coffee_id != null && merged.coffee_id !== (previous?.coffee_id ?? null) && !("roast_date" in change)
      ? (db
          .prepare(
            `SELECT id, roast_date, added_at FROM stock_refills
             WHERE coffee_id = ? AND roast_date IS NOT from_roast_date AND setup_id IS NULL AND added_at > ? AND added_at <= ?
             ORDER BY added_at, id`
          )
          .all(merged.coffee_id as number, validFrom, now) as Array<{ id: number; roast_date: string; added_at: number }>)
      : [];
  if (missed.length === 0) {
    insert();
    return newest();
  }
  return transaction(db, () => {
    insert();
    const opened = newest();
    // Another period since then is in force: this one only fills in history.
    if (currentSetup(db)?.id !== opened.id) return opened;
    for (const refill of missed) {
      const { id } = recordSetup(db, { roast_date: refill.roast_date, valid_from: refill.added_at });
      db.prepare("UPDATE stock_refills SET setup_id = ? WHERE id = ?").run(id, refill.id);
    }
    return newest();
  });
}

/** Move an existing setup's start, for correcting when a change really happened. */
export function moveSetup(db: DatabaseSync, setupId: number, validFrom: number): SetupRow | null {
  const exists = db.prepare("SELECT 1 FROM setups WHERE id = ?").get(setupId);
  if (!exists) return null;
  db.prepare("UPDATE setups SET valid_from = ? WHERE id = ?").run(validFrom, setupId);
  return db.prepare("SELECT * FROM setups WHERE id = ?").get(setupId) as unknown as SetupRow;
}

const EDITABLE = ["roast_date", "grind_setting", "dose_g", "basket", "note"] as const;

/**
 * Correct the values of an existing setup period.
 *
 * Distinct from recordSetup: that opens a new period because something actually
 * changed at the grinder, whereas this fixes a period that was recorded wrong —
 * a typo, or a value entered on the wrong scale. Every shot in the period
 * re-derives, which is the point.
 */
export function updateSetup(db: DatabaseSync, setupId: number, change: SetupChange): SetupRow | null {
  const existing = db.prepare("SELECT * FROM setups WHERE id = ?").get(setupId) as unknown as SetupRow | undefined;
  if (!existing) return null;

  const assignments: string[] = [];
  const values: Array<string | number | null> = [];
  for (const field of EDITABLE) {
    if (!(field in change)) continue;
    const raw = (change as any)[field];
    assignments.push(`${field} = ?`);
    values.push(typeof raw === "string" ? raw.trim() || null : (raw ?? null));
  }
  if (change.coffee_id !== undefined || change.bean !== undefined || change.roaster !== undefined) {
    const coffee = resolveCoffee(db, change, existing);
    assignments.push("coffee_id = ?", "bean = ?", "roaster = ?");
    values.push(coffee.coffee_id, coffee.bean, coffee.roaster);
  }
  if (change.valid_from !== undefined) {
    assignments.push("valid_from = ?");
    values.push(change.valid_from);
  }
  if (assignments.length === 0) return existing;

  return transaction(db, () => {
    db.prepare(`UPDATE setups SET ${assignments.join(", ")} WHERE id = ?`).run(...values, setupId);
    const updated = db.prepare("SELECT * FROM setups WHERE id = ?").get(setupId) as unknown as SetupRow;
    carryStock(db, existing, updated);
    return updated;
  });
}

/**
 * Weighings and refills name a bag by coffee and roast date. When a corrected
 * date leaves no period on the old one, the bag was that one all along, and
 * its stock events follow it; otherwise they would point at a bag that no
 * longer exists and the stock would jump back to the nominal weight.
 */
function carryStock(db: DatabaseSync, before: SetupRow, after: SetupRow): void {
  if (before.coffee_id == null || before.coffee_id !== after.coffee_id || before.roast_date === after.roast_date) return;
  const { coffee_id: coffee, roast_date: from } = before;
  if (db.prepare("SELECT 1 FROM setups WHERE coffee_id = ? AND roast_date IS ? LIMIT 1").get(coffee, from)) return;
  for (const [table, column] of [["stock_calibrations", "roast_date"], ["stock_refills", "roast_date"], ["stock_refills", "from_roast_date"]]) {
    db.prepare(`UPDATE ${table} SET ${column} = ? WHERE coffee_id = ? AND ${column} IS ?`).run(after.roast_date, coffee, from);
  }
}
