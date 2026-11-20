// The sort and filter rules behind every table header (ui/lib/tablekit.js). The page part is checked by hand in a browser, so only the pure rules are here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { compare, firstDir, kindOf, passes, watchTables } from "../ui/lib/tablekit.js";

test("a column is a number, a date or words, and missing values do not vote", () => {
  assert.equal(kindOf(["12", "1,204", "3 days", "none"]), "number");
  assert.equal(kindOf(["2026-11-19 06:40", "2026-11-18", "never"]), "date");
  assert.equal(kindOf(["12", "twelve"]), "text");
  assert.equal(kindOf([]), "text");
});

test("sorting puts numbers in numeric order and a missing value last in both directions", () => {
  const sort = (keys, kind, dir) => [...keys].sort((a, b) => compare(a, b, kind, dir));
  assert.deepEqual(sort(["9", "10", "none", "2"], "number", "ascending"), ["2", "9", "10", "none"]);
  assert.deepEqual(sort(["9", "10", "none", "2"], "number", "descending"), ["10", "9", "2", "none"]);
  assert.deepEqual(sort(["b", "", "A", "c2", "c10"], "text", "ascending"), ["A", "b", "c2", "c10", ""]);
  assert.deepEqual(sort(["2026-11-18", "2026-11-19 06:40", "never"], "date", "descending"), ["2026-11-19 06:40", "2026-11-18", "never"]);
});

test("a first click starts with the most for numbers and dates, and A to Z for words", () => {
  assert.equal(firstDir("number"), "descending");
  assert.equal(firstDir("date"), "descending");
  assert.equal(firstDir("text"), "ascending");
});

test("a typed filter is contains, and a number column also takes >, >=, <, <=, = and a range", () => {
  assert.ok(passes("Recall uses rank fusion", "", "FUSION", "text", false));
  assert.ok(!passes("Recall uses rank fusion", "", "keyword", "text", false));
  assert.ok(passes("1,204", "1,204", ">1000", "number", false));
  assert.ok(!passes("5", "5", ">5", "number", false));
  assert.ok(passes("5", "5", ">= 5", "number", false));
  assert.ok(passes("5", "5", "2-9", "number", false));
  assert.ok(!passes("12", "12", "2-9", "number", false));
  assert.ok(passes("12 days", "12 days", "12", "number", false), "a plain number falls back to contains");
  assert.ok(!passes("none", "none", ">1", "number", false), "a missing value never passes a comparison");
});

test("a choice from a list matches the exact words, never a part of them", () => {
  assert.ok(passes("active", "", "active", "text", true));
  assert.ok(!passes("inactive", "", "active", "text", true));
  assert.ok(passes("anything", "", "", "text", true), "an empty filter passes everything");
});

test("watching tables does nothing where the page has no MutationObserver", () => {
  assert.equal(typeof MutationObserver, "undefined");
  assert.equal(watchTables({}), undefined);
});
