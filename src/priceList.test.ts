import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./db/db.js";
import { DEFAULT_PRICE_LIST, formatMoney, priceList, priceOrder, updatePriceList } from "./priceList.js";

const fresh = () => openDatabase(join(mkdtempSync(join(tmpdir(), "bm-prices-")), "archive.db"));

test("a list nobody saved is the default; a saved empty list stays empty", () => {
  const db = fresh();
  assert.deepEqual(priceList(db), DEFAULT_PRICE_LIST);
  updatePriceList(db, { currency: "Kč", items: [] });
  assert.deepEqual(priceList(db).items, []);
});

test("the list refuses what a receipt could not show", () => {
  const db = fresh();
  assert.throws(() => updatePriceList(db, { items: [{ name: "", price: 10 }] }), /no name/);
  assert.throws(() => updatePriceList(db, { items: [{ name: "Latte", price: -1 }] }), /price/);
  assert.throws(() => updatePriceList(db, { items: [{ name: "Latte", price: 80 }, { name: "latte", price: 90 }] }), /twice/);
  assert.deepEqual(priceList(db), DEFAULT_PRICE_LIST, "a refused update changes nothing");
});

test("an order is priced against the list now, merged, in the list's order", () => {
  const db = fresh();
  updatePriceList(db, { currency: "Kč", items: [{ name: "Cappuccino", price: 75 }, { name: "Flat white", price: 85.5 }] });
  const order = priceOrder(db, [{ name: "flat white", qty: 1 }, { name: "Cappuccino", qty: 1 }, { name: "Cappuccino", qty: 1 }]);
  assert.deepEqual(order, {
    currency: "Kč",
    total: 235.5,
    lines: [
      { name: "Cappuccino", price: 75, qty: 2, amount: 150 },
      { name: "Flat white", price: 85.5, qty: 1, amount: 85.5 },
    ],
  });
  assert.equal(priceOrder(db, null), null, "no order is the plain receipt");
  assert.equal(priceOrder(db, [{ name: "Cappuccino", qty: 0 }]), null, "nothing counted is no order");
  assert.throws(() => priceOrder(db, [{ name: "Mocha", qty: 1 }]), /not on the price list/);
  assert.throws(() => priceOrder(db, [{ name: "Cappuccino", qty: 1.5 }]), /quantity/);
});

test("money reads as on a Czech or an English receipt", () => {
  assert.equal(formatMoney(160, "Kč", "cs"), "160 Kč");
  assert.equal(formatMoney(4.5, "€", "cs"), "4,50 €");
  assert.equal(formatMoney(4.5, "£", "en"), "4.50 £");
});
