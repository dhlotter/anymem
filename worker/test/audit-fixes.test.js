// Ways a closed device could read text it must not, each closed at its cause: old brief text left in a card's history, a restore
// that stores memories before the rows that hide them, and a new memory that is readable before its private link. All names are invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SMALL_MODEL } from "../ai.js";
import { dropCapsule, onChange } from "../capsule.js";
import { briefsStep } from "../cron/briefs.js";
import { countedEnv, createBudget } from "../cron/budget.js";
import { indexMemories } from "../search/indexer.js";
import { createApp } from "./helpers/app.js";
import { DAY, dump, restore, row, rows, seed, storeOf } from "./helpers/maintenance.js";
import { about, addSubject, device } from "./helpers/subjects.js";
import { NEW_FACT, NEW_WINS, OLD_FACT, QUIET, put, scriptModel } from "./helpers/write.js";

const ON = { SUBJECTS: "on", SUBJECTS_AUTO: "on", SUBJECTS_BRIEFS: "on" };
const post = (app, path, body) => app.call(path, { method: "POST", body });
const status = async (app, id, d) => (await app.call(`/entry?id=${id}`, { token: d.token })).status;

// ------------------------------------------------------------------ the text of a replaced brief

/** The model writes one line for each memory it is shown, citing it. */
function copyingModel(app) {
  app.env.AI.reply(SMALL_MODEL, (input) => {
    const blocks = [...input.messages[1].content.matchAll(/<memory id="([^"]+)" date="[^"]+">\n([\s\S]*?)\n<\/memory>/g)];
    return { response: { lines: blocks.map((m) => ({ section: "now", text: m[2].split("\n").at(-1), ids: [m[1]] })) } };
  });
}

async function build(app) {
  const now = () => app.clock.t;
  const budget = createBudget({ now, subrequests: 500 });
  return briefsStep(countedEnv(app.env, budget), { now, budget });
}

/** A shared card whose first brief cites two memories. */
async function builtCard() {
  const app = await createApp({ env: ON });
  const card = await addSubject(app, { slug: "pip", kind: "pet", name: "Pip" });
  const ids = [];
  for (const [i, text] of ["Pip weighs 12 kilos.", "Pip is a beagle."].entries()) {
    ids.push(await seed(app, { name: `pip-${i}`, text }));
    await about(app, ids[i], card);
  }
  copyingModel(app);
  assert.equal((await build(app)).built, 1);
  assert.match((await row(app, card)).body, /12 kilos/);
  app.clock.t += DAY;
  return { app, card, ids };
}

const historyHolds = async (app, card, text) => (await rows(app, "SELECT snapshot FROM memory_versions WHERE memory_id = ?", card)).some((v) => text.test(v.snapshot));

test("a rebuild leaves no version with the text of the brief before it, so a later forget has nothing to miss", async () => {
  const { app, card, ids } = await builtCard();
  await storeOf(app).unlink(ids[0], card, "about");
  assert.equal((await build(app)).built, 1);
  assert.equal(await historyHolds(app, card, /12 kilos/), false);
  await post(app, "/forget", { id: ids[0] });
  // An undo cannot bring the old text back either.
  await post(app, "/undo", { id: card });
  assert.doesNotMatch((await row(app, card)).body, /12 kilos/);
});

test("a build that writes the same text again does not make the history forget which text was built", async () => {
  const { app, card, ids } = await builtCard();
  // The member changes and its line does not, so the brief is built again and the card stays as it is.
  await post(app, "/update", { id: ids[1], content: "---\nname: pip-1\ndescription: a new description\n---\n\nPip is a beagle." });
  assert.equal((await build(app)).built, 1);
  app.clock.t += DAY;
  await storeOf(app).unlink(ids[0], card, "about");
  assert.equal((await build(app)).built, 1);
  assert.equal(await historyHolds(app, card, /12 kilos/), false);
});

/** Runs edit after the clear has picked the card: before the store loads it (early), or just before the write. times says how often. */
function duringClear(app, edit, { early = false, times = 1 } = {}) {
  const { prepare, batch } = app.env.DB;
  const state = { ran: 0 };
  let armed = false;
  app.env.DB.prepare = (sql) => {
    if (/DELETE FROM memory_keys WHERE memory_id = \? AND key_type = 'question'/.test(sql) && state.ran < times) armed = true;
    return prepare.call(app.env.DB, sql);
  };
  app.env.DB.batch = async (list) => {
    if (armed && (early || list.length > 5)) {
      armed = false;
      state.ran++;
      await edit();
    }
    return batch.call(app.env.DB, list);
  };
  return state;
}

test("a clear that loses a race to an edit of the built text is done again at once, twice when it must", async () => {
  const { app, card, ids } = await builtCard();
  const race = duringClear(app, () => storeOf(app).append(card, "One more line."), { times: 2 });
  assert.equal((await post(app, "/forget", { id: ids[0] })).status, 200);
  assert.equal(race.ran, 2);
  assert.doesNotMatch((await row(app, card)).body, /12 kilos/);
  assert.equal(await historyHolds(app, card, /12 kilos/), false);
});

test("a clear that loses a race to a brief saved by hand leaves that brief alone, however early it lands", async () => {
  for (const early of [false, true]) {
    const { app, card, ids } = await builtCard();
    const race = duringClear(app, async () => assert.equal((await post(app, "/subject/update", { slug: "pip", brief: "My own words about Pip." })).status, 200), { early });
    assert.equal((await post(app, "/forget", { id: ids[0] })).status, 200);
    assert.equal(race.ran, 1);
    assert.match((await row(app, card)).body, /My own words/);
    assert.equal(await historyHolds(app, card, /12 kilos/), false);
  }
});

test("a clear that loses a race to a rebuild that no longer cites the memory leaves the new brief alone", async () => {
  const { app, card, ids } = await builtCard();
  await storeOf(app).unlink(ids[0], card, "about");
  const race = duringClear(app, async () => assert.equal((await build(app)).built, 1));
  assert.equal((await post(app, "/forget", { id: ids[0] })).status, 200);
  assert.equal(race.ran, 1);
  const { body } = await row(app, card);
  assert.match(body, /beagle/);
  assert.doesNotMatch(body, /12 kilos/);
});

test("a nightly clear leaves a brief alone when the memory it cites came back just before the write", async () => {
  const { app, card, ids } = await builtCard();
  const { clearIneligible } = await import("../subjects/clear.js");
  const trash = (at) => app.env.DB.prepare("UPDATE memories SET deleted_at = ? WHERE id = ?").bind(at, ids[0]).run();
  await trash(app.clock.t);
  const race = duringClear(app, () => trash(null));
  assert.deepEqual(await clearIneligible(app.env, { now: () => app.clock.t }), []);
  assert.equal(race.ran, 1);
  assert.match((await row(app, card)).body, /12 kilos/);
});

test("a nightly clear that loses a race finds its card again, also when another card has taken its place in the limit", async () => {
  const { app, card, ids } = await builtCard();
  const { clearIneligible } = await import("../subjects/clear.js");
  const other = await addSubject(app, { slug: "other", brief: "Pip weighs 12 kilos." });
  // The scan goes by id, so the card that sorts last is the one a newcomer can push out of the limit.
  const [first, last] = [card, other].sort();
  const cite = (id) => app.env.DB.prepare("INSERT INTO links (source_id, target_id, link_type, created_at, made_by) VALUES (?, ?, 'derived_from', 1, 'system')").bind(id, ids[0]).run();
  await app.env.DB.prepare("DELETE FROM links WHERE link_type = 'derived_from'").run();
  await cite(last);
  await app.env.DB.prepare("UPDATE memories SET deleted_at = 1 WHERE id = ?").bind(ids[0]).run();
  const race = duringClear(app, async () => {
    await storeOf(app).append(last, "One more line.");
    await cite(first);
  });
  assert.deepEqual(await clearIneligible(app.env, { now: () => app.clock.t, limit: 1 }), [last]);
  assert.equal(race.ran, 1);
  assert.doesNotMatch((await row(app, last)).body, /12 kilos/);
});

test("a write that read the card before a rebuild is refused, so it cannot bring the old text back", async () => {
  const { app, card, ids } = await builtCard();
  await storeOf(app).unlink(ids[0], card, "about");
  const batch = app.env.DB.batch.bind(app.env.DB);
  let raced = false;
  // The rebuild lands between the append's read of the card and its write.
  app.env.DB.batch = async (list) => {
    const out = await batch(list);
    if (!raced) {
      raced = true;
      app.env.DB.batch = batch;
      assert.equal((await build(app)).built, 1);
    }
    return out;
  };
  await assert.rejects(storeOf(app).append(card, "One more line."), { code: "lost_race" });
  assert.equal(raced, true);
  assert.doesNotMatch((await row(app, card)).body, /12 kilos/);
  assert.equal(await historyHolds(app, card, /12 kilos/), false);
});

test("a rebuild keeps the version a person wrote, and so does the one after it", async () => {
  const { app, card } = await builtCard();
  await post(app, "/subject/update", { slug: "pip", brief: "My own words about Pip." });
  await post(app, "/subject/update", { slug: "pip", fields: { brief_pinned: null } });
  await about(app, await seed(app, { name: "pip-new", text: "Pip likes the garden." }), card);
  app.clock.t += DAY;
  assert.equal((await build(app)).built, 1);
  await about(app, await seed(app, { name: "pip-newer", text: "Pip hates the rain." }), card);
  app.clock.t += DAY;
  assert.equal((await build(app)).built, 1);
  assert.equal(await historyHolds(app, card, /My own words/), true);
  assert.equal(await historyHolds(app, card, /likes the garden/), false);
  await post(app, "/undo", { id: card });
  assert.match((await row(app, card)).body, /My own words/);
});

test("a brief saved by hand takes the text of the built brief out of the history, and a second one keeps the first", async () => {
  const { app, card } = await builtCard();
  await post(app, "/subject/update", { slug: "pip", brief: "My own words about Pip." });
  assert.equal(await historyHolds(app, card, /12 kilos/), false);
  await post(app, "/subject/update", { slug: "pip", brief: "Other words about Pip." });
  assert.equal(await historyHolds(app, card, /My own words/), true);
});

// ------------------------------------------------------------------ a restore

const mk = (id, over = {}) => ({ id, content: `text ${id}`, content_hash: id, origin: "system", valid_from: 1, created_at: 1, updated_at: 1, tags: [], ...over });
const sub = (id, slug, over = {}) => ({ id, slug, kind: "pet", status: "active", scope: "private", fields: "{}", aliases: "[]", created_at: 2, updated_at: 3, ...over });
const aboutLink = (source_id, target_id, over = {}) => ({ source_id, target_id, link_type: "about", created_at: 4, ...over });
const importing = (app, doc) => post(app, "/import", { format: 2, ...doc });

test("a restore that cannot store a private subject is refused before anything is written", async () => {
  const cases = {
    "a taken slug": { subjects: [sub("card", "taken")] },
    "a proposal with a taken slug": { subjects: [sub("card", "taken", { scope: "shared", status: "proposed" })] },
    "a scope nobody knows": { subjects: [sub("card", "pip", { scope: "Private" })] },
    "a missing card": { subjects: [sub("ghost", "pip")] },
    "a bad field": { subjects: [sub("card", "pip", { fields: "[1]" })] },
    "two rows with one slug": { subjects: [sub("card", "pip"), sub("m1", "pip")] },
    "a card the database refuses": { entries: [mk("m1"), mk("card", { origin: "nonsense" })], subjects: [sub("card", "pip")] },
    "a card that is not valid": { entries: [mk("card", { tags: "x" }), mk("m1")], subjects: [sub("card", "pip")] },
  };
  for (const [name, doc] of Object.entries(cases)) {
    const app = await createApp();
    await addSubject(app, { slug: "taken" });
    const before = await dump(app);
    const res = await importing(app, { entries: [mk("m1"), mk("card")], links: [aboutLink("m1", "card")], ...doc });
    assert.deepEqual([res.status, res.json.code], [409, "private_subject"], name);
    assert.deepEqual(await dump(app), before, name);
  }
});

test("a malformed link or rejection is refused before anything is written, on the first page", async () => {
  for (const bad of [{ links: [{ source_id: "m1" }] }, { link_rejections: [{ source_id: "m1" }] }]) {
    const app = await createApp();
    const res = await importing(app, { entries: [mk("m1"), mk("m2")], offset: 0, limit: 1, ...bad });
    assert.equal(res.status, 400);
    assert.equal((await rows(app, "SELECT id FROM memories")).length, 0);
  }
});

test("no page of a restore leaves a private card or its member readable by a closed device", async () => {
  const app = await createApp();
  const closed = await device(app, { allowPrivate: false });
  // The member comes first and its card last, so the card has to be brought forward.
  const doc = { entries: [mk("member"), mk("plain"), mk("shared"), mk("card")], subjects: [sub("shared", "cottage", { scope: "shared" }), sub("card", "pip")], links: [aboutLink("member", "card"), aboutLink("member", "shared", { made_by: "system", confidence: 1 })] };
  const total = { imported: 0, subjects: 0, links: 0 };
  for (let offset = 0; offset < 4; offset++) {
    const { json } = await importing(app, { ...doc, offset, limit: 1 });
    for (const k of Object.keys(total)) total[k] += json[k];
    assert.deepEqual(json.errors, []);
    assert.deepEqual([await status(app, "member", closed), await status(app, "card", closed)], [404, 404], `after page ${offset}`);
  }
  assert.equal(await status(app, "plain", closed), 200);
  assert.deepEqual(total, { imported: 4, subjects: 2, links: 2 });
  assert.deepEqual((await rows(app, "SELECT target_id FROM links")).map((l) => l.target_id), ["card"], "the system's shared link of a private member goes");
});

test("a restore cut into several documents hides a member too, when the card went in with an earlier one", async () => {
  const app = await createApp();
  const closed = await device(app, { allowPrivate: false });
  await importing(app, { entries: [mk("card")], subjects: [sub("card", "pip")] });
  await importing(app, { entries: [mk("member"), mk("m2")], links: [aboutLink("member", "card")], offset: 0, limit: 1 });
  assert.equal(await status(app, "member", closed), 404);
});

/** Runs step before (or after) each batch of the database. */
function onBatch(app, { before = async () => {}, after = async () => {} }) {
  const batch = app.env.DB.batch.bind(app.env.DB);
  app.env.DB.batch = async (list) => {
    await before(batch);
    const out = await batch(list);
    await after(batch);
    return out;
  };
}

test("a member is hidden after every single batch of a restore, also of the last page", async () => {
  const app = await createApp();
  const closed = await device(app, { allowPrivate: false });
  const { hiddenIds } = await import("../subjects/private.js");
  const seen = [];
  onBatch(app, {
    after: async () => {
      const stored = (await rows(app, "SELECT id FROM memories WHERE id = 'member'")).length;
      if (stored) seen.push((await hiddenIds(app.env.DB, ["member"], { kind: "device", id: closed.id })).has("member"));
    },
  });
  const doc = { entries: [mk("member"), mk("shared"), mk("card")], subjects: [sub("shared", "cottage", { scope: "shared" }), sub("card", "pip")], links: [aboutLink("member", "card"), aboutLink("member", "shared", { made_by: "system", confidence: 1 })] };
  assert.equal((await importing(app, doc)).status, 200);
  assert.ok(seen.length >= 3, "the check ran after the member, the links and the subjects");
  assert.deepEqual(seen.filter((h) => !h), []);
});

test("two subjects with one id are refused, so the row that was checked is the row that is stored", async () => {
  const app = await createApp();
  const res = await importing(app, { entries: [mk("card")], subjects: [sub("card", "pip"), sub("card", "pip-two", { scope: "shared" })] });
  assert.equal(res.status, 400);
  assert.equal((await rows(app, "SELECT id FROM memories")).length, 0);
});

test("a slug that is taken while the restore runs refuses it, and the card is not stored", async () => {
  const app = await createApp();
  let batches = 0;
  // The first batch is the check of the document. The slug goes before the second.
  onBatch(app, { before: async () => void (++batches === 2 && (await addSubject(app, { slug: "pip" }))) });
  const res = await importing(app, { entries: [mk("m1"), mk("card")], subjects: [sub("card", "pip")], links: [aboutLink("m1", "card")] });
  assert.deepEqual([res.status, res.json.code], [409, "private_subject"]);
  assert.deepEqual(await rows(app, "SELECT id FROM memories WHERE id IN ('m1', 'card')"), []);
});

test("a database that is busy while a private card goes in is a server error, not a bad document", async () => {
  const app = await createApp();
  let batches = 0;
  onBatch(app, { before: async () => { if (++batches === 2) throw new Error("D1_ERROR: overloaded"); } });
  const res = await importing(app, { entries: [mk("card")], subjects: [sub("card", "pip")] });
  assert.ok(res.status >= 500, String(res.status));
});

test("a device comes back only after the rest of the restore is done", async () => {
  const app = await createApp();
  const prepare = app.env.DB.prepare.bind(app.env.DB);
  const order = [];
  app.env.DB.prepare = (sql) => {
    if (/INTO devices/.test(sql)) order.push("devices");
    if (/FROM subjects s JOIN memories c/.test(sql)) order.push("clear");
    return prepare(sql);
  };
  await restore(app, { format: 2, entries: [mk("m1")], devices: [{ id: "d1", label: "x", token_hash: "a".repeat(64), created_at: 5 }], reactivate_devices: ["d1"] });
  assert.deepEqual(order, ["clear", "devices"]);
});

// ------------------------------------------------------------------ a new memory

/** Runs check once, right after the memory with this text is stored and before anything else happens. */
function onStored(app, text, check) {
  const batch = app.env.DB.batch.bind(app.env.DB);
  const state = { ran: false };
  app.env.DB.batch = async (list) => {
    const out = await batch(list);
    const { results } = await app.env.DB.prepare("SELECT id FROM memories WHERE instr(content, ?) > 0").bind(text).all();
    if (results.length && !state.ran) {
      state.ran = true;
      app.env.DB.batch = batch;
      await check(results[0].id);
    }
    return out;
  };
  return state;
}

test("a new memory that names a private subject is hidden from the moment it is stored, with one audit row for the link", async () => {
  const app = await createApp({ env: ON });
  scriptModel(app.env.AI, { ...QUIET });
  const closed = await device(app, { allowPrivate: false });
  const pip = await addSubject(app, { slug: "pip", kind: "pet", name: "Pip", scope: "private" });
  const text = "Pip is on a strict diet from the vet.";
  const stored = onStored(app, text, async (id) => assert.equal(await status(app, id, closed), 404));
  const { json } = await put(app, text);
  assert.equal(stored.ran, true);
  assert.deepEqual((await rows(app, "SELECT target_id, made_by FROM links WHERE source_id = ?", json.id)).map((l) => ({ ...l })), [{ target_id: pip, made_by: "system" }]);
  assert.equal((await rows(app, "SELECT id FROM audit WHERE route = 'assign.link'")).length, 1);
});

test("a memory that replaces a private one is hidden from the moment it is stored, with SUBJECTS_AUTO off too", async () => {
  const app = await createApp({ env: { SUBJECTS: "on" } });
  scriptModel(app.env.AI, { ...QUIET });
  const closed = await device(app, { allowPrivate: false });
  const card = await addSubject(app, { slug: "secret-host", scope: "private" });
  const old = (await put(app, OLD_FACT)).json;
  await about(app, old.id, card);
  scriptModel(app.env.AI, { ...QUIET, "contradiction-detect": { match: 1 }, "contradiction-confirm": NEW_WINS });
  const stored = onStored(app, NEW_FACT, async (id) => assert.equal(await status(app, id, closed), 404));
  const { json } = await put(app, NEW_FACT);
  assert.equal(json.replaced?.id, old.id);
  assert.equal(stored.ran, true);
  assert.equal(await status(app, json.id, closed), 404);
});

test("a memory that replaces one a closed device may read stays readable, whoever wrote it", async () => {
  const app = await createApp({ env: { SUBJECTS: "on" } });
  scriptModel(app.env.AI, { ...QUIET });
  const closed = await device(app, { allowPrivate: false });
  const card = await addSubject(app, { slug: "secret-host", scope: "private" });
  const open = await addSubject(app, { slug: "staging" });
  const old = (await put(app, OLD_FACT)).json;
  await about(app, old.id, card);
  await about(app, old.id, open);
  scriptModel(app.env.AI, { ...QUIET, "contradiction-detect": { match: 1 }, "contradiction-confirm": NEW_WINS });
  const { json } = await put(app, NEW_FACT, {}, { token: closed.token });
  assert.equal(json.replaced?.id, old.id);
  assert.equal(await status(app, json.id, closed), 200);
});

test("a memory that replaces a private one and names another private subject does not take the shared link along", async () => {
  const app = await createApp({ env: ON });
  scriptModel(app.env.AI, { ...QUIET });
  const closed = await device(app, { allowPrivate: false });
  const first = await addSubject(app, { slug: "first-secret", scope: "private" });
  const open = await addSubject(app, { slug: "open-work" });
  const old = (await put(app, OLD_FACT)).json;
  await about(app, old.id, first);
  await about(app, old.id, open);
  const pip = await addSubject(app, { slug: "pip", kind: "pet", name: "Pip", scope: "private" });
  scriptModel(app.env.AI, { ...QUIET, "contradiction-detect": { match: 1 }, "contradiction-confirm": NEW_WINS });
  const text = `${NEW_FACT} Pip was there.`;
  const { json } = await put(app, text);
  assert.equal(json.replaced?.id, old.id);
  assert.deepEqual((await rows(app, "SELECT target_id FROM links WHERE source_id = ? AND link_type = 'about'", json.id)).map((l) => l.target_id).sort(), [first, pip].sort());
  assert.equal(await status(app, json.id, closed), 404);
});

test("when the private subjects cannot be read nothing is saved, and a store without any saves as always", async () => {
  for (const scope of ["private", "shared"]) {
    const app = await createApp({ env: ON });
    scriptModel(app.env.AI, { ...QUIET });
    await addSubject(app, { slug: "pip", kind: "pet", name: "Pip", scope });
    const prepare = app.env.DB.prepare.bind(app.env.DB);
    app.env.DB.prepare = (sql) => {
      if (/FROM subjects/.test(sql) && /aliases/.test(sql)) throw new Error("D1_ERROR: overloaded");
      return prepare(sql);
    };
    const res = await put(app, "Pip is on a strict diet from the vet.");
    app.env.DB.prepare = prepare;
    const stored = (await rows(app, "SELECT id FROM memories WHERE content LIKE '%strict diet%'")).length;
    assert.deepEqual([res.status, stored], scope === "private" ? [503, 0] : [res.status, 1], scope);
  }
});

test("a private subject that turns shared while the memory is saved does not make it readable", async () => {
  const app = await createApp({ env: ON });
  scriptModel(app.env.AI, { ...QUIET });
  const closed = await device(app, { allowPrivate: false });
  const pip = await addSubject(app, { slug: "pip", kind: "pet", name: "Pip", scope: "private" });
  const rex = await addSubject(app, { slug: "rex", kind: "pet", name: "Rex", scope: "private" });
  for (const turned of [pip, rex]) {
    await app.env.DB.prepare("UPDATE subjects SET scope = 'private'").run();
    const { prepare, batch } = app.env.DB;
    let storing = false, turnedNow = false;
    app.env.DB.prepare = (sql) => ((storing ||= /^INSERT INTO memories/.test(sql)), prepare.call(app.env.DB, sql));
    app.env.DB.batch = async (list) => {
      if (storing && !turnedNow) {
        turnedNow = true;
        await prepare.call(app.env.DB, "UPDATE subjects SET scope = 'shared' WHERE id = ?").bind(turned).run();
      }
      return batch.call(app.env.DB, list);
    };
    const { json } = await put(app, `Pip and Rex share a vet, note ${turned}.`);
    app.env.DB.prepare = prepare;
    app.env.DB.batch = batch;
    assert.equal(turnedNow, true);
    assert.equal(await status(app, json.id, closed), 404);
  }
});

test("a replacement of a private memory stays hidden when the subject its text names turns shared while it is saved", async () => {
  const app = await createApp({ env: ON });
  scriptModel(app.env.AI, { ...QUIET });
  const closed = await device(app, { allowPrivate: false });
  const first = await addSubject(app, { slug: "first-secret", scope: "private" });
  const old = (await put(app, OLD_FACT)).json;
  await about(app, old.id, first);
  const pip = await addSubject(app, { slug: "pip", kind: "pet", name: "Pip", scope: "private" });
  scriptModel(app.env.AI, { ...QUIET, "contradiction-detect": { match: 1 }, "contradiction-confirm": NEW_WINS });
  const { prepare } = app.env.DB;
  let turned = false;
  // The insert is prepared after the match and run a moment later.
  app.env.DB.prepare = (sql) => {
    const made = prepare.call(app.env.DB, sql);
    if (!turned && /^INSERT INTO memories/.test(sql)) {
      turned = true;
      const batch = app.env.DB.batch;
      app.env.DB.batch = async (list) => {
        app.env.DB.batch = batch;
        await prepare.call(app.env.DB, "UPDATE subjects SET scope = 'shared' WHERE id = ?").bind(pip).run();
        return batch.call(app.env.DB, list);
      };
    }
    return made;
  };
  const { json } = await put(app, `${NEW_FACT} Pip was there.`);
  assert.equal(turned, true);
  assert.equal(json.replaced?.id, old.id);
  assert.equal(await status(app, json.id, closed), 404);
});

test("a shared card that cites a member of a private subject is hidden from a closed device until its brief is cleared", async () => {
  const { app, card, ids } = await builtCard();
  await indexMemories(app.env, ids, () => app.clock.t);
  const closed = await device(app, { allowPrivate: false });
  const open = await device(app, { allowPrivate: true });
  const seen = async (d) => {
    const call = (path, opts = {}) => app.call(path, { token: d.token, ...opts });
    return {
      entry: (await call(`/entry?id=${card}`)).status,
      history: (await call(`/history?id=${card}`)).status,
      subject: (await call("/subject?slug=pip")).status,
      listed: (await call("/subjects")).json.subjects.some((s) => s.id === card),
      bySlug: /12 kilos/.test((await call("/recall?subject=pip")).json.subject?.brief),
      byQuery: (await call("/recall?query=Pip%20is%20a%20beagle")).json.subjects.some((x) => /12 kilos/.test(x.brief)),
    };
  };
  const all = { entry: 200, history: 200, subject: 200, listed: true };
  assert.deepEqual(await seen(closed), { ...all, bySlug: true, byQuery: true });
  // The state between the link and the clear, or after a clear that failed.
  const secret = await addSubject(app, { slug: "secret", scope: "private" });
  await app.env.DB.prepare("INSERT INTO links (source_id, target_id, link_type, created_at, made_by) VALUES (?, ?, 'about', 1, 'system')").bind(ids[0], secret).run();
  assert.deepEqual(await seen(closed), { entry: 404, history: 404, subject: 404, listed: false, bySlug: false, byQuery: false });
  assert.deepEqual(await seen(open), { ...all, bySlug: true, byQuery: true });
  const { clearIneligible } = await import("../subjects/clear.js");
  assert.deepEqual(await clearIneligible(app.env, { now: () => app.clock.t }), [card]);
  assert.deepEqual(await seen(closed), { ...all, bySlug: false, byQuery: false });
});

test("a clear that follows a change leaves the brief alone when the change was taken back before the write", async () => {
  const { app, card, ids } = await builtCard();
  const { clearCiting } = await import("../subjects/clear.js");
  const secret = await addSubject(app, { slug: "secret", scope: "private" });
  await about(app, ids[1], secret);
  await build(app);
  await app.env.DB.prepare("INSERT INTO links (source_id, target_id, link_type, created_at, made_by) VALUES (?, ?, 'about', 1, 'system')").bind(ids[0], secret).run();
  const race = duringClear(app, () => app.env.DB.prepare("DELETE FROM links WHERE source_id = ? AND target_id = ?").bind(ids[0], secret).run());
  assert.deepEqual(await clearCiting(app.env, { ids: [ids[0]], now: () => app.clock.t, sharedOnly: true, after: true, why: "member.private" }), []);
  assert.equal(race.ran, 1);
  assert.match((await row(app, card)).body, /12 kilos/);
});

test("a clear with a limit of zero blanks nothing", async () => {
  const { app, card, ids } = await builtCard();
  const { clearIneligible } = await import("../subjects/clear.js");
  await app.env.DB.prepare("UPDATE memories SET deleted_at = 1 WHERE id = ?").bind(ids[0]).run();
  assert.deepEqual(await clearIneligible(app.env, { now: () => app.clock.t, limit: 0 }), []);
  assert.match((await row(app, card)).body, /12 kilos/);
});

test("recall by subject hides a shared card that itself belongs only to a private subject", async () => {
  const app = await createApp({ env: ON });
  const closed = await device(app, { allowPrivate: false });
  const secret = await addSubject(app, { slug: "secret", scope: "private" });
  const card = await addSubject(app, { slug: "pip", kind: "pet", name: "Pip" });
  const found = async (d) => (await app.call("/recall?subject=pip", { token: d?.token })).status;
  assert.equal(await found(closed), 200);
  await about(app, card, secret);
  assert.equal(await found(closed), 404);
  assert.equal(await found(), 200);
});

test("a shared brief that cites the card of a subject goes when that subject turns private, and is not built from it again", async () => {
  const app = await createApp({ env: ON });
  const closed = await device(app, { allowPrivate: false });
  const other = await addSubject(app, { slug: "vet", brief: "The vet code is 4711." });
  const card = await addSubject(app, { slug: "pip", kind: "pet", name: "Pip" });
  await about(app, other, card);
  await about(app, await seed(app, { name: "breed", text: "Pip is a beagle." }), card);
  copyingModel(app);
  assert.equal((await build(app)).built > 0, true);
  assert.match((await row(app, card)).body, /4711/);
  // The state right after the scope changed: the card is hidden until its brief is gone.
  await app.env.DB.prepare("UPDATE subjects SET scope = 'private' WHERE id = ?").bind(other).run();
  assert.equal(await status(app, card, closed), 404);
  await app.env.DB.prepare("UPDATE subjects SET scope = 'shared' WHERE id = ?").bind(other).run();
  assert.equal((await post(app, "/subject/update", { slug: "vet", scope: "private" })).status, 200);
  assert.doesNotMatch((await row(app, card)).body, /4711/);
  assert.equal(await status(app, card, closed), 200);
  await build(app);
  assert.match((await row(app, card)).body, /beagle/);
  assert.doesNotMatch((await row(app, card)).body, /4711/);
});

test("a read that races a clear never returns the text the clear took away", async () => {
  for (const path of ["/entry?id=", "/history?id=", "/subject?id="]) {
    const { app, card, ids } = await builtCard();
    const { clearIneligible } = await import("../subjects/clear.js");
    const closed = await device(app, { allowPrivate: false });
    const secret = await addSubject(app, { slug: "secret", scope: "private" });
    await app.env.DB.prepare("INSERT INTO links (source_id, target_id, link_type, created_at, made_by) VALUES (?, ?, 'about', 1, 'system')").bind(ids[0], secret).run();
    const { prepare } = app.env.DB;
    let cleared = false;
    // The clear commits right before the first question whether the device may see the card.
    app.env.DB.prepare = (sql) => {
      const made = prepare.call(app.env.DB, sql);
      if (cleared || !sql.startsWith("SELECT j.value AS id FROM json_each(?) j WHERE NOT")) return made;
      return {
        bind: (...args) => ({
          all: async () => {
            cleared = true;
            await clearIneligible(app.env, { now: () => app.clock.t });
            return made.bind(...args).all();
          },
        }),
      };
    };
    const res = await app.call(path + card, { token: closed.token });
    assert.equal(cleared, true);
    // The history lists versions without their text, so there the version that held the brief is what must be gone.
    const left = await rows(app, "SELECT seq FROM memory_versions WHERE memory_id = ?", card);
    if (path.startsWith("/history")) assert.deepEqual(res.json.versions.map((v) => v.seq).sort(), left.map((v) => v.seq).sort());
    assert.doesNotMatch(JSON.stringify(res.json), /12 kilos/);
  }
});

test("a read during which the card turns hidden is refused", async () => {
  for (const path of ["/entry?id=", "/history?id=", "/subject?id="]) {
    const { app, card, ids } = await builtCard();
    const closed = await device(app, { allowPrivate: false });
    const secret = await addSubject(app, { slug: "secret", scope: "private" });
    const { prepare } = app.env.DB;
    let asked = 0;
    // The first question is answered yes, and the memory joins the private subject before the second one.
    app.env.DB.prepare = (sql) => {
      const made = prepare.call(app.env.DB, sql);
      if (!sql.startsWith("SELECT j.value AS id FROM json_each(?) j WHERE NOT")) return made;
      return {
        bind: (...args) => ({
          all: async () => {
            if (++asked === 2) await prepare.call(app.env.DB, "INSERT INTO links (source_id, target_id, link_type, created_at, made_by) VALUES (?, ?, 'about', 1, 'system')").bind(ids[0], secret).run();
            return made.bind(...args).all();
          },
        }),
      };
    };
    assert.equal((await app.call(path + card, { token: closed.token })).status, 404, path);
  }
});

test("the link from a brief to a memory it cites cannot be removed on its own", async () => {
  const { app, card, ids } = await builtCard();
  const res = await post(app, "/unlink", { source_id: card, target_id: ids[0], type: " Derived_From " });
  assert.equal(res.status, 400);
  assert.equal(res.json.code, "brief_citation");
  const none = await seed(app, { name: "other", text: "Something else." });
  assert.deepEqual((await post(app, "/unlink", { source_id: card, target_id: none, type: "derived_from" })).json, { ok: true, removed: false });
  await post(app, "/forget", { id: ids[0] });
  assert.doesNotMatch((await row(app, card)).body, /12 kilos/);
});

for (const how of ["clear", "rebuild"]) test(`a ${how} drops the cached capsule that holds the card`, async () => {
  const { app, card, ids } = await builtCard();
  await app.env.DB.prepare("UPDATE memories SET status = 'canonical', pinned = 1 WHERE id = ?").bind(card).run();
  for (const tag of ["capsule:core", "capsule-slot:identity"]) await app.env.DB.prepare("INSERT INTO memory_tags (memory_id, tag) VALUES (?, ?)").bind(card, tag).run();
  const capsule = async () => JSON.stringify((await app.call("/prompt-capsules/core")).json);
  assert.match(await capsule(), /12 kilos/);
  const generation = async () => (await app.env.DB.prepare("SELECT value FROM meta WHERE key = 'capsule_gen'").first())?.value;
  const before = await generation();
  if (how === "clear") assert.equal((await post(app, "/forget", { id: ids[0] })).status, 200);
  else {
    await storeOf(app).unlink(ids[0], card, "about");
    assert.equal((await build(app)).built, 1);
  }
  assert.notEqual(await generation(), before, "a rebuild that is running does not store what it read");
  assert.doesNotMatch(await capsule(), /12 kilos/);
});

for (const end of ["target", "source"]) test(`a link to a private subject with its ${end} in the trash is refused and clears nothing`, async () => {
  const { app, card, ids } = await builtCard();
  const secret = await addSubject(app, { slug: "secret", scope: "private" });
  await app.env.DB.prepare("UPDATE memories SET deleted_at = ? WHERE id = ?").bind(app.clock.t, end === "target" ? secret : ids[0]).run();
  assert.equal((await post(app, "/link", { source_id: ids[0], target_id: secret, type: "about" })).status, 404);
  assert.match((await row(app, card)).body, /12 kilos/);
});

test("a subject turns private together with its members, and a clear that failed is finished by sending the request again", async () => {
  const app = await createApp({ env: ON });
  const closed = await device(app, { allowPrivate: false });
  const diary = await addSubject(app, { slug: "diary" });
  const card = await addSubject(app, { slug: "pip", kind: "pet", name: "Pip" });
  const id = await seed(app, { name: "weight", text: "Pip weighs 12 kilos." });
  await about(app, id, diary);
  await app.env.DB.prepare("INSERT INTO links (source_id, target_id, link_type, created_at, made_by) VALUES (?, ?, 'about', 1, 'system')").bind(id, card).run();
  copyingModel(app);
  await build(app);
  assert.match((await row(app, card)).body, /12 kilos/);
  // Everything after the write of the scope fails.
  const { prepare } = app.env.DB;
  app.env.DB.prepare = (sql) => {
    if (sql.startsWith("SELECT source_id FROM links WHERE target_id = ?")) throw new Error("D1 is away");
    return prepare.call(app.env.DB, sql);
  };
  assert.equal((await post(app, "/subject/update", { slug: "diary", scope: "private" })).status, 500);
  app.env.DB.prepare = prepare;
  assert.equal(await status(app, id, closed), 404);
  assert.equal(await status(app, card, closed), 404);
  assert.equal((await post(app, "/subject/update", { slug: "diary", scope: "private" })).status, 200);
  assert.doesNotMatch((await row(app, card)).body, /12 kilos/);
  assert.equal(await status(app, card, closed), 200);
});

test("an undo that makes a memory deprecated again clears the brief that cites it", async () => {
  const { app, card, ids } = await builtCard();
  await post(app, "/status", { id: ids[0], status: "deprecated" });
  await post(app, "/status", { id: ids[0], status: "active" });
  assert.match((await row(app, card)).body, /12 kilos/);
  assert.equal((await post(app, "/undo", { id: ids[0] })).json.entry.status, "deprecated");
  assert.doesNotMatch((await row(app, card)).body, /12 kilos/);
});

test("an undo whose clear fails is kept and says so, because sending it again would take it back", async () => {
  const { app, card, ids } = await builtCard();
  await post(app, "/status", { id: ids[0], status: "deprecated" });
  await post(app, "/status", { id: ids[0], status: "active" });
  const race = duringClear(app, () => { throw new Error("D1 is away"); });
  const res = await post(app, "/undo", { id: ids[0] });
  assert.equal(race.ran, 1);
  assert.equal(res.status, 200);
  assert.equal(res.json.entry.status, "deprecated");
  assert.equal(res.json.briefs, "pending");
  assert.match((await row(app, card)).body, /12 kilos/);
  await build(app);
  assert.doesNotMatch((await row(app, card)).body, /12 kilos/);
});

test("a citation that a build adds while an unlink runs is not removed", async () => {
  const { app, card, ids } = await builtCard();
  const cited = () => rows(app, "SELECT target_id FROM links WHERE link_type = 'derived_from' AND source_id = ?", card);
  await app.env.DB.prepare("DELETE FROM links WHERE link_type = 'derived_from' AND target_id = ?").bind(ids[0]).run();
  const { prepare } = app.env.DB;
  let added = false;
  // The build lands right after the unlink has looked for the link.
  app.env.DB.prepare = (sql) => {
    const made = prepare.call(app.env.DB, sql);
    if (added || !/^SELECT (made_by|1 AS n FROM links JOIN)/.test(sql)) return made;
    return {
      bind: (...args) => ({
        first: async () => {
          const found = await made.bind(...args).first();
          added = true;
          await prepare.call(app.env.DB, "INSERT INTO links (source_id, target_id, link_type, created_at, made_by) VALUES (?, ?, 'derived_from', 1, 'system')").bind(card, ids[0]).run();
          return found;
        },
      }),
    };
  };
  await post(app, "/unlink", { source_id: card, target_id: ids[0], type: "derived_from" });
  assert.equal(added, true);
  assert.ok((await cited()).some((l) => l.target_id === ids[0]));
});

test("a citation is kept when its card becomes a subject while an unlink runs", async () => {
  const { app, card, ids } = await builtCard();
  const db = app.env.DB;
  await db.prepare("UPDATE links SET made_by = 'system' WHERE source_id = ? AND link_type = 'derived_from'").bind(card).run();
  const subject = await db.prepare("SELECT * FROM subjects WHERE id = ?").bind(card).first();
  await db.prepare("DELETE FROM subjects WHERE id = ?").bind(card).run();
  const { batch } = db;
  let ran = false;
  // An import registers the subject between the read of the link and the write that removes it.
  db.batch = async (list) => {
    if (!ran) {
      ran = true;
      const cols = Object.keys(subject);
      await db.prepare(`INSERT INTO subjects (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...Object.values(subject)).run();
    }
    return batch.call(db, list);
  };
  assert.deepEqual(await storeOf(app).unlink(card, ids[0], "derived_from"), { removed: false });
  db.batch = batch;
  assert.equal(ran, true);
  assert.equal((await rows(app, "SELECT 1 FROM links WHERE source_id = ? AND target_id = ? AND link_type = 'derived_from'", card, ids[0])).length, 1);
  assert.equal((await rows(app, "SELECT 1 FROM link_rejections WHERE source_id = ? AND target_id = ?", card, ids[0])).length, 0);
});

test("the cached capsule is found by an id that JSON writes with an escape", async () => {
  const app = await createApp({ env: ON });
  const id = 'card "1"';
  const fill = () => app.env.DB.prepare("INSERT OR REPLACE INTO capsule_cache (id, body, etag, built_at) VALUES (1, ?, 'x', 1)").bind(JSON.stringify({ sections: [{ slot: "identity", content: "old", source_id: id }], chars: 3 })).run();
  const cached = async () => (await rows(app, "SELECT 1 FROM capsule_cache")).length;
  await fill();
  await app.env.DB.batch(dropCapsule(app.env.DB, "another"));
  assert.equal(await cached(), 1);
  await app.env.DB.batch(dropCapsule(app.env.DB, id));
  assert.equal(await cached(), 0);
  await fill();
  await onChange(app.env.DB, [id]);
  assert.equal(await cached(), 0);
});
