import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { currentSetup, openDatabase } from "./db/db.js";
import { coffeeSummary, createCoffee, getCoffee } from "./coffees.js";
import { recordSetup, updateSetup } from "./setups.js";
import { bags, calibrateStock, currentStock } from "./coffeeStats.js";
import { RefillError, refillCoffee, refillState, undoRefill } from "./stockRefill.js";
import { exportArchive, importArchive } from "./transfer.js";

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;
const OLD = "2026-11-01";
const NEW = "2026-11-15";

function scratch(t: TestContext): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), "bm-refill-"));
  const db = openDatabase(join(dir, "archive.db"));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return db;
}

function pull(db: DatabaseSync, id: number, at: number): void {
  db.prepare("INSERT INTO shots (id, device_id, started_at, ingested_at, kind) VALUES (?, ?, ?, 0, 'shot')").run(id, id, at);
}

/** A coffee in use, 250 g bag, five doses of 18 g pulled: 160 g left. */
function brewing(t: TestContext, bagG: number | null = 250) {
  const db = scratch(t);
  const coffee = createCoffee(db, { name: "Uganda Zebigi", roaster: "Father's", bag_g: bagG });
  recordSetup(db, { coffee_id: coffee.id, roast_date: OLD, grind_setting: "12", dose_g: 18, valid_from: NOW - 3 * DAY });
  for (let i = 0; i < 5; i++) pull(db, i + 1, NOW - 2 * DAY + i * 3600);
  const left = (date: string | null) => bags(db, getCoffee(db, coffee.id)!).find((b) => b.roast_date === date)?.remaining_g;
  const setups = () => (db.prepare("SELECT COUNT(*) AS n FROM setups").get() as { n: number }).n;
  return { db, id: coffee.id, left, setups };
}

const code = (expected: string) => (error: unknown) => error instanceof RefillError && error.code === expected;

test("a refill adds to what is left, and later doses count down from the sum", (t) => {
  const { db, id, setups } = brewing(t);
  assert.equal(currentStock(db)!.remaining_g, 160);
  refillCoffee(db, id, { added_g: 1000 }, NOW - DAY);
  assert.equal(currentStock(db)!.remaining_g, 1160);
  assert.equal(setups(), 1);
  pull(db, 6, NOW - 3600);
  assert.equal(currentStock(db)!.remaining_g, 1142);
  // Pulled before the refill, archived after it.
  pull(db, 7, NOW - DAY - 600);
  assert.equal(currentStock(db)!.remaining_g, 1124);
});

test("refills add up, and a weighing after them wins", (t) => {
  const { db, id } = brewing(t);
  refillCoffee(db, id, { added_g: 1000 }, NOW - DAY);
  refillCoffee(db, id, { added_g: 250 }, NOW - DAY + 60);
  assert.equal(currentStock(db)!.remaining_g, 1410);
  calibrateStock(db, 1380, NOW - 3600);
  assert.equal(currentStock(db)!.remaining_g, 1380);
  refillCoffee(db, id, { added_g: 100 }, NOW - 1800);
  assert.equal(currentStock(db)!.remaining_g, 1480);
});

test("a bag overdrawn on paper counts as empty, an unknown one as nothing", (t) => {
  const over = brewing(t, 50);
  refillCoffee(over.db, over.id, { added_g: 1000 }, NOW - DAY);
  assert.equal(currentStock(over.db)!.remaining_g, 1000);

  const unknown = brewing(t, null);
  assert.equal(refillState(unknown.db, getCoffee(unknown.db, unknown.id)!)!.remaining_g, null);
  refillCoffee(unknown.db, unknown.id, { added_g: 1000 }, NOW - DAY);
  assert.equal(currentStock(unknown.db)!.remaining_g, 1000);
});

test("a new roast date takes everything left with it; undo brings it back", (t) => {
  const { db, id, left, setups } = brewing(t);
  const refill = refillCoffee(db, id, { added_g: 1000, roast_date: NEW }, NOW - DAY);
  assert.equal(setups(), 2);
  assert.equal(currentSetup(db)!.roast_date, NEW);
  assert.equal(currentSetup(db)!.grind_setting, "12");
  assert.equal(left(NEW), 1160);
  assert.equal(left(OLD), 0);
  assert.equal(bags(db, getCoffee(db, id)!).find((b) => b.roast_date === OLD)!.shots, 5);

  // A shot and a grind change on the new date fall back to the old bag.
  pull(db, 6, NOW - 7200);
  recordSetup(db, { grind_setting: "11", valid_from: NOW - 3600 });
  assert.equal(left(NEW), 1142);
  undoRefill(db, id, refill.id);
  assert.equal(currentSetup(db)!.roast_date, OLD);
  assert.equal(currentSetup(db)!.grind_setting, "11");
  assert.equal(setups(), 2);
  assert.equal(left(OLD), 142);
  assert.equal(left(NEW), undefined);
});

test("undo keeps the refill's period when it was corrected since", (t) => {
  const { db, id, setups } = brewing(t);
  const refill = refillCoffee(db, id, { added_g: 1000, roast_date: NEW }, NOW - DAY);
  updateSetup(db, refill.setup_id!, { grind_setting: "10" });
  undoRefill(db, id, refill.id);
  assert.equal(setups(), 2);
  assert.equal(currentSetup(db)!.grind_setting, "10");
  assert.equal(currentSetup(db)!.roast_date, OLD);
});

test("undo reaches the refill's period after it was moved back", (t) => {
  const { db, id } = brewing(t);
  const refill = refillCoffee(db, id, { added_g: 1000, roast_date: NEW }, NOW - DAY);
  updateSetup(db, refill.setup_id!, { valid_from: NOW - DAY - 3600 });
  undoRefill(db, id, refill.id);
  assert.equal(currentSetup(db)!.roast_date, OLD);
  assert.equal(currentStock(db)!.remaining_g, 160);
});

test("a coffee not in use is refilled where it stands; its new date waits for the switch", (t) => {
  const { db, id, left } = brewing(t);
  const other = createCoffee(db, { name: "Other" });
  recordSetup(db, { coffee_id: other.id, roast_date: "2026-11-05", valid_from: NOW - DAY });
  const before = currentSetup(db)!;
  refillCoffee(db, id, { added_g: 1000, roast_date: NEW }, NOW - 7200);
  assert.deepEqual(currentSetup(db), before);
  assert.equal(left(NEW), 1160);
  assert.equal(left(OLD), 0);
  assert.equal(coffeeSummary(db, id)!.bags, 2);
  // One more on top goes to the same waiting bag.
  const second = refillCoffee(db, id, { added_g: 40 }, NOW - 7000);
  assert.equal(second.roast_date, NEW);

  recordSetup(db, { coffee_id: id, valid_from: NOW - 3600 });
  assert.equal(currentSetup(db)!.roast_date, NEW);
  assert.equal(currentStock(db)!.remaining_g, 1200);
});

test("a switch recorded late still picks up a refill made since", (t) => {
  const { db, id, left } = brewing(t);
  const other = createCoffee(db, { name: "Other" });
  recordSetup(db, { coffee_id: other.id, valid_from: NOW - DAY });
  const refill = refillCoffee(db, id, { added_g: 1000, roast_date: NEW }, NOW - 7200);
  pull(db, 6, NOW - 9000);
  recordSetup(db, { coffee_id: id, valid_from: NOW - 10800 });
  assert.equal(currentSetup(db)!.roast_date, NEW);
  assert.equal(currentStock(db)!.remaining_g, 1142);
  assert.equal(left(OLD), 0);
  undoRefill(db, id, refill.id);
  assert.equal(currentSetup(db)!.roast_date, OLD);
  assert.equal(currentStock(db)!.remaining_g, 142);
});

test("a roast date named at the switch wins over the waiting one", (t) => {
  const { db, id } = brewing(t);
  const other = createCoffee(db, { name: "Other" });
  recordSetup(db, { coffee_id: other.id, valid_from: NOW - DAY });
  refillCoffee(db, id, { added_g: 1000, roast_date: NEW }, NOW - 7200);
  recordSetup(db, { coffee_id: id, roast_date: OLD, valid_from: NOW - 3600 });
  assert.equal(currentSetup(db)!.roast_date, OLD);
});

test("only the latest refill can be undone, and not after a newer weighing", (t) => {
  const { db, id } = brewing(t);
  const first = refillCoffee(db, id, { added_g: 1000 }, NOW - DAY);
  const second = refillCoffee(db, id, { added_g: 100 }, NOW - DAY + 60);
  assert.throws(() => undoRefill(db, id, first.id), code("UNDO_CLOSED"));
  assert.throws(() => undoRefill(db, id, 999), code("REFILL_NOT_FOUND"));
  undoRefill(db, id, second.id);
  assert.equal(currentStock(db)!.remaining_g, 1160);
  calibrateStock(db, 1100, NOW - 3600);
  assert.equal(refillState(db, getCoffee(db, id)!)!.last!.undoable, false);
  assert.throws(() => undoRefill(db, id, first.id), code("UNDO_CLOSED"));
});

test("a refill that makes no sense stores nothing", (t) => {
  const { db, id, setups } = brewing(t);
  recordSetup(db, { roast_date: NEW, valid_from: NOW - DAY });
  const never = createCoffee(db, { name: "Never ground" });
  for (const added_g of [0, -5, 5000.1, 0.01, Number.NaN, "1000", null, undefined]) {
    assert.throws(() => refillCoffee(db, id, { added_g }), code("INVALID"), String(added_g));
  }
  for (const roast_date of ["2026-02-30", "yesterday", "2999-01-01"]) {
    assert.throws(() => refillCoffee(db, id, { added_g: 100, roast_date }), code("INVALID"), roast_date);
  }
  assert.throws(() => refillCoffee(db, id, { added_g: 100, roast_date: OLD }), code("ROAST_DATE_USED"));
  assert.throws(() => refillCoffee(db, never.id, { added_g: 100 }), code("INVALID"));
  assert.throws(() => refillCoffee(db, 999, { added_g: 100 }), code("COFFEE_NOT_FOUND"));
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM stock_refills").get() as { n: number }).n, 0);
  assert.equal(setups(), 2);
});

test("correcting a bag's roast date takes its refills and weighings along", (t) => {
  const { db, id } = brewing(t);
  calibrateStock(db, 150, NOW - DAY);
  refillCoffee(db, id, { added_g: 1000 }, NOW - 7200);
  updateSetup(db, currentSetup(db)!.id, { roast_date: "2026-11-02" });
  assert.equal(currentStock(db)!.remaining_g, 1150);
  // Half a correction would detach them: a failing step takes the date back too.
  db.exec("CREATE TRIGGER block BEFORE UPDATE ON stock_refills BEGIN SELECT RAISE(ABORT, 'blocked'); END");
  assert.throws(() => updateSetup(db, currentSetup(db)!.id, { roast_date: "2026-11-03" }));
  assert.equal(currentSetup(db)!.roast_date, "2026-11-02");
});

test("refills and their coffees survive an export and import", (t) => {
  const { db, id } = brewing(t);
  refillCoffee(db, id, { added_g: 1000 }, NOW - DAY);
  const target = scratch(t);
  createCoffee(target, { name: "Replaced by the import" });
  importArchive(target, exportArchive(db));
  assert.equal(currentStock(target)!.name, "Uganda Zebigi");
  assert.equal(currentStock(target)!.remaining_g, 1160);
});
