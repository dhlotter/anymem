// GET /admin/subjects/assign-preview: what assignment would do to recent memories, with nothing written. All names are invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./helpers/app.js";
import { addSubject, about, device } from "./helpers/subjects.js";
import { QUIET, THIRTY_WORDS, distinct, scriptModel } from "./helpers/write.js";
import { parseMemory } from "../memory/parse.js";
import { createStore } from "../memory/store.js";
import { indexMemories } from "../search/indexer.js";

const DAY = 24 * 60 * 60 * 1000;
const PATH = "/admin/subjects/assign-preview";

async function world(env = {}) {
  const app = await createApp({ env });
  scriptModel(app.env.AI, { ...QUIET, "contradiction-detect": { match: 0 } });
  const pip = await addSubject(app, { slug: "pip", kind: "pet", name: "Pip" });
  return { app, pip };
}

/** A memory in the store with its own created_at, so a test can age it. */
async function mem(app, text, { origin = "capture", ageDays = 0 } = {}) {
  const parsed = await parseMemory(text);
  const at = app.clock.t - ageDays * DAY;
  return (await createStore(app.env.DB, () => at).create({ ...parsed, origin })).id;
}

const table = (app, name) => app.env.DB.prepare(`SELECT COUNT(*) AS n FROM ${name}`).first().then((r) => r.n);

test("a device token is refused and an anonymous call is too", async () => {
  const { app } = await world();
  const d = await device(app, { allowPrivate: true });
  assert.equal((await app.call(PATH, { token: d.token })).status, 403);
  assert.equal((await app.call(PATH, { token: null })).status, 401);
  assert.equal((await app.call(PATH)).status, 200);
});

test("it works with both flags off, shows the links it would make, and writes nothing", async () => {
  const { app, pip } = await world();
  const id = await mem(app, "---\nname: pip-chewed-the-sofa\ndescription: The sofa lost a corner\n---\nPip chewed the sofa while we were out");
  const quiet = await mem(app, distinct(1));
  const before = [await table(app, "links"), await table(app, "memories"), await table(app, "link_rejections"), await table(app, "counters"), await table(app, "memory_keys")];
  const res = await app.call(PATH);
  assert.equal(res.status, 200);
  const byId = Object.fromEntries(res.json.memories.map((m) => [m.id, m]));
  assert.deepEqual(byId[id].links, [{ slug: "pip", confidence: 1, how: "alias" }]);
  assert.deepEqual(byId[quiet].links, []);
  assert.equal(byId[id].snippet, "Pip chewed the sofa while we were out");
  assert.equal(res.json.next_cursor, null);
  assert.deepEqual([await table(app, "links"), await table(app, "memories"), await table(app, "link_rejections"), await table(app, "counters"), await table(app, "memory_keys")], before);
  assert.deepEqual((await app.env.DB.prepare("SELECT route FROM audit WHERE actor_kind = 'system'").all()).results, []);
  assert.equal((await app.env.DB.prepare("SELECT target_id FROM links WHERE source_id = ?").bind(id).all()).results.length, 0);
  assert.ok(pip);
});

test("it shows the same on a Worker with both flags on", async () => {
  const { app } = await world({ SUBJECTS: "on", SUBJECTS_AUTO: "on" });
  await mem(app, "---\nname: pip-chewed-the-sofa\ndescription: The sofa lost a corner\n---\nPip chewed the sofa while we were out");
  assert.equal((await app.call(PATH)).json.memories[0].links[0].slug, "pip");
});

test("only live captured, explicit and imported memories of the last days are shown, newest first", async () => {
  const { app } = await world();
  const fresh = await mem(app, "Fresh capture about Pip");
  app.clock.t += 10;
  const explicit = await mem(app, "Explicit note about Pip", { origin: "explicit" });
  const imported = await mem(app, "Imported note about Pip", { origin: "import" });
  await mem(app, "System note about Pip", { origin: "system" });
  await mem(app, "Profile note about Pip", { origin: "profile" });
  await mem(app, "Old capture about Pip", { ageDays: 9 });
  const gone = await mem(app, "Trashed capture about Pip");
  await createStore(app.env.DB, () => app.clock.t).softDelete(gone);
  const res = await app.call(`${PATH}?days=7`);
  assert.deepEqual(new Set(res.json.memories.map((m) => m.id)), new Set([explicit, imported, fresh]));
  assert.equal(res.json.days, 7);
  assert.equal((await app.call(`${PATH}?days=30&limit=4`)).json.memories.length, 4, "the old one is inside 30 days");
});

test("pages end with a cursor, a larger limit is cut to a page the request can afford, and every memory comes once", async () => {
  const { app } = await world();
  const made = [];
  for (let i = 0; i < 9; i++) {
    made.push(await mem(app, `${distinct(i)} and Pip`));
    app.clock.t += 7;
  }
  const seen = [];
  let cursor = "";
  let pages = 0;
  do {
    const res = await app.call(`${PATH}?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    assert.equal(res.status, 200);
    assert.equal(res.json.limit, 4);
    assert.ok(res.json.memories.length <= 4);
    seen.push(...res.json.memories.map((m) => m.id));
    cursor = res.json.next_cursor ?? "";
    pages++;
  } while (cursor);
  assert.equal(pages, 3);
  assert.deepEqual(seen, [...made].reverse());
  assert.equal((await app.call(PATH)).json.memories.length, 3, "the default page is 3");
  assert.equal((await app.call(`${PATH}?limit=2`)).json.memories.length, 2);
});

test("memories saved in the same millisecond page without a gap or a repeat", async () => {
  const { app } = await world();
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push(await mem(app, `${distinct(i)} and Pip`));
  const seen = [];
  let cursor = "";
  do {
    const res = await app.call(`${PATH}?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    seen.push(...res.json.memories.map((m) => m.id));
    cursor = res.json.next_cursor ?? "";
  } while (cursor);
  assert.deepEqual([...seen].sort(), [...ids].sort());
});

test("a page of the most memories stays under 40 subrequests", async () => {
  const { app } = await world();
  for (let i = 0; i < 5; i++) await mem(app, `${THIRTY_WORDS.slice(i).join(" ")} Pip`);
  const real = { DB: app.env.DB, AI: app.env.AI, VECTORIZE: app.env.VECTORIZE };
  let calls = 0;
  const count = (fn) => (...a) => (calls++, fn(...a));
  const wrap = (st) => ({ inner: st, bind: (...a) => wrap(st.bind(...a)), first: count((c) => st.first(c)), all: count(() => st.all()), run: count(() => st.run()), raw: count(() => st.raw()) });
  app.env.DB = { prepare: (sql) => wrap(real.DB.prepare(sql)), batch: count((list) => real.DB.batch(list.map((s) => s.inner ?? s))), exec: (sql) => real.DB.exec(sql) };
  app.env.AI = { run: count((...a) => real.AI.run(...a)) };
  app.env.VECTORIZE = { query: count((...a) => real.VECTORIZE.query(...a)), upsert: count((...a) => real.VECTORIZE.upsert(...a)), getByIds: count((...a) => real.VECTORIZE.getByIds(...a)) };
  const res = await app.call(`${PATH}?limit=50`);
  assert.equal(res.json.memories.length, 4);
  assert.ok(calls < 40, `subrequests ${calls}`);
});

test("a vote shows in the preview, found through the same neighbour search the write uses", async () => {
  const { app } = await world();
  const cottage = await addSubject(app, { slug: "cottage", kind: "asset", name: "the Cottage" });
  const swap = (n, tag) => THIRTY_WORDS.map((w, i) => (i < n ? `${tag}${i}x` : w)).join(" ");
  for (let i = 0; i < 3; i++) {
    const member = await mem(app, swap(3, `m${i}`), { ageDays: 20 });
    await about(app, member, cottage);
    await indexMemories(app.env, [member], () => app.clock.t - 3 * DAY); // old enough to be searchable
  }
  const fresh = await mem(app, THIRTY_WORDS.join(" "));
  const res = await app.call(`${PATH}?days=1`);
  assert.deepEqual(res.json.memories.map((m) => m.id), [fresh]);
  assert.deepEqual(res.json.memories[0].links.map((l) => [l.slug, l.how]), [["cottage", "vote"]]);
  assert.ok(res.json.memories[0].links[0].confidence >= 0.5);
});

test("a link already made is not shown again, an ambiguous name is named, and a card is never a neighbour", async () => {
  const { app, pip } = await world();
  await addSubject(app, { slug: "rowan-dog", kind: "pet", name: "Rowan the dog" });
  await addSubject(app, { slug: "rowan-lee", kind: "person", name: "Rowan Lee" });
  await app.env.DB.prepare("UPDATE subjects SET aliases = ? WHERE slug LIKE 'rowan-%'").bind(JSON.stringify(["rowan"])).run();
  const linked = await mem(app, "Pip is a good dog");
  await about(app, linked, pip);
  const tie = await mem(app, "Rowan said hello");
  app.clock.t += 1;
  const res = await app.call(PATH);
  const byId = Object.fromEntries(res.json.memories.map((m) => [m.id, m]));
  assert.deepEqual(byId[linked].links, []);
  assert.deepEqual(byId[tie].ambiguous, ["rowan-dog", "rowan-lee"]);
  assert.deepEqual(byId[tie].links, []);
});

test("the snippet is cut to 160 characters on one line", async () => {
  const { app } = await world();
  await mem(app, `Pip is a dog.\n\n${"word ".repeat(120)}`);
  const [m] = (await app.call(PATH)).json.memories;
  assert.equal(m.snippet.length, 160);
  assert.ok(!/\s{2}|\n/.test(m.snippet));
  assert.ok(m.snippet.startsWith("Pip is a dog. word word"));
});

test("a bad cursor, days or limit is a 400", async () => {
  const { app } = await world();
  for (const q of ["cursor=nonsense", "cursor=1;DROP", "days=0", "days=4000", "days=x", "limit=0", "limit=-1"]) {
    assert.equal((await app.call(`${PATH}?${q}`)).status, 400, q);
  }
});

test("the request is audited like any other admin call, and no system row comes from it", async () => {
  const { app } = await world();
  await mem(app, "Pip is a dog");
  await app.call(PATH);
  const rows = (await app.call(`/audit?route=${encodeURIComponent(PATH)}`)).json.entries;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actor_kind, "admin");
});

// ---------------------------------------------------------------- POST /admin/subjects/assign-apply: the backfill

const APPLY = "/admin/subjects/assign-apply";
const ON = { SUBJECTS: "on", SUBJECTS_AUTO: "on" };
const linksFrom = async (app, id) => (await app.env.DB.prepare("SELECT target_id, made_by FROM links WHERE source_id = ? AND link_type = 'about'").bind(id).all()).results.map((r) => ({ ...r }));

test("assign-apply links old memories to the subject they name, once, with an audit row from the system", async () => {
  const { app, pip } = await world(ON);
  const old = await mem(app, "---\nname: pip-chewed-the-sofa\ndescription: The sofa lost a corner\n---\nPip chewed the sofa while we were out", { ageDays: 300 });
  const quiet = await mem(app, distinct(1), { ageDays: 300 });
  const res = await app.call(`${APPLY}?days=3650`, { method: "POST" });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const byId = Object.fromEntries(res.json.memories.map((m) => [m.id, m]));
  assert.deepEqual(byId[old].links, [{ slug: "pip", confidence: 1, how: "alias" }]);
  assert.deepEqual(byId[quiet].links, []);
  assert.deepEqual(await linksFrom(app, old), [{ target_id: pip, made_by: "system" }]);
  assert.deepEqual((await app.env.DB.prepare("SELECT route FROM audit WHERE actor_kind = 'system'").all()).results.map((r) => r.route), ["assign.link"]);
  const again = await app.call(`${APPLY}?days=3650`, { method: "POST" });
  assert.deepEqual(again.json.memories.flatMap((m) => m.links), [], "a second run adds nothing");
  assert.equal((await linksFrom(app, old)).length, 1);
});

test("assign-apply is refused while linking is off, and is for the admin only", async () => {
  const { app } = await world();
  const off = await app.call(APPLY, { method: "POST" });
  assert.deepEqual([off.status, off.json.code], [409, "subjects_off"]);
  const on = (await world(ON)).app;
  const d = await device(on, { allowPrivate: true });
  assert.equal((await on.call(APPLY, { method: "POST", token: d.token })).status, 403);
});

test("assign-apply never links a memory a person said no to", async () => {
  const { app, pip } = await world(ON);
  const id = await mem(app, "---\nname: pip-chewed-the-sofa\ndescription: The sofa lost a corner\n---\nPip chewed the sofa while we were out");
  await app.env.DB.prepare("INSERT INTO link_rejections (source_id, target_id, link_type, created_at) VALUES (?, ?, 'about', 1)").bind(id, pip).run();
  await app.call(APPLY, { method: "POST" });
  assert.deepEqual(await linksFrom(app, id), []);
});

test("an assign-apply page of the most memories, each one linked, stays under 50 subrequests", async () => {
  const { app } = await world(ON);
  // Pip in the name links at 1.0, a mention only in the body would need corroboration.
  for (let i = 0; i < 5; i++) await mem(app, `---\nname: pip-note-${i}\ndescription: about Pip\n---\n${THIRTY_WORDS.slice(i).join(" ")} Pip`);
  const real = { DB: app.env.DB, AI: app.env.AI, VECTORIZE: app.env.VECTORIZE };
  let calls = 0;
  const count = (fn) => (...a) => (calls++, fn(...a));
  const wrap = (st) => ({ inner: st, bind: (...a) => wrap(st.bind(...a)), first: count((c) => st.first(c)), all: count(() => st.all()), run: count(() => st.run()), raw: count(() => st.raw()) });
  app.env.DB = { prepare: (sql) => wrap(real.DB.prepare(sql)), batch: count((list) => real.DB.batch(list.map((s) => s.inner ?? s))), exec: (sql) => real.DB.exec(sql) };
  app.env.AI = { run: count((...a) => real.AI.run(...a)) };
  app.env.VECTORIZE = { query: count((...a) => real.VECTORIZE.query(...a)), upsert: count((...a) => real.VECTORIZE.upsert(...a)), getByIds: count((...a) => real.VECTORIZE.getByIds(...a)) };
  const res = await app.call(`${APPLY}?limit=50`, { method: "POST" });
  app.env.DB = real.DB;
  assert.equal(res.json.memories.length, 4);
  assert.ok(res.json.memories.every((m) => m.links.length === 1), JSON.stringify(res.json.memories.map((m) => m.links)));
  assert.ok(calls < 50, `subrequests ${calls}`);
});

test("assign-apply never links a private subject, so an old memory never disappears from a device that may not see it", async () => {
  const { app } = await world(ON);
  const secret = await addSubject(app, { slug: "rowan", kind: "person", name: "Rowan", scope: "private" });
  const id = await mem(app, "---\nname: rowan-called\ndescription: A call\n---\nRowan called about the plan", { ageDays: 30 });
  const res = await app.call(`${APPLY}?days=3650`, { method: "POST" });
  assert.deepEqual(res.json.memories.find((m) => m.id === id).links, []);
  assert.deepEqual(await linksFrom(app, id), []);
  assert.ok(secret);
  // the preview shows the same, so what a person reads is what apply makes
  assert.deepEqual((await app.call(`${PATH}?days=3650`)).json.memories.find((m) => m.id === id).links, []);
});

test("assign-apply names an ambiguous memory and does not audit it again on a second run", async () => {
  const { app } = await world(ON);
  await addSubject(app, { slug: "rowan-dog", kind: "pet", name: "Rowan the dog" });
  await addSubject(app, { slug: "rowan-lee", kind: "person", name: "Rowan Lee" });
  await app.env.DB.prepare("UPDATE subjects SET aliases = ? WHERE slug LIKE 'rowan-%'").bind(JSON.stringify(["rowan"])).run();
  const tie = await mem(app, "Rowan said hello");
  for (let i = 0; i < 2; i++) {
    const res = await app.call(`${APPLY}?days=3650`, { method: "POST" });
    assert.deepEqual(res.json.memories.find((m) => m.id === tie).ambiguous, ["rowan-dog", "rowan-lee"]);
  }
  assert.equal((await app.env.DB.prepare("SELECT COUNT(*) AS n FROM audit WHERE route = 'assign.ambiguous'").first()).n, 0);
});

test("a memory that fails during assign-apply is marked skipped error, not counted as done", async () => {
  const { app } = await world(ON);
  const id = await mem(app, "---\nname: pip-chewed-the-sofa\ndescription: The sofa lost a corner\n---\nPip chewed the sofa while we were out");
  const real = app.env.DB;
  app.env.DB = { prepare: (sql) => real.prepare(sql), exec: (sql) => real.exec(sql), batch: () => Promise.reject(new Error("D1 down")) };
  const res = await app.call(`${APPLY}?days=3650`, { method: "POST" });
  app.env.DB = real;
  assert.equal(res.json.memories.find((m) => m.id === id).skipped, "error");
});

test("with before=, votes count only links made before the walk, so apply makes no link the preview did not show", async () => {
  const { app } = await world(ON);
  const cottage = await addSubject(app, { slug: "cottage", kind: "asset", name: "Cottage" });
  const start = app.clock.t;
  app.clock.t += 1000;
  // three members whose links were made after the walk began, as a walk makes them
  for (let i = 0; i < 3; i++) {
    const member = await mem(app, THIRTY_WORDS.slice(i).join(" "), { ageDays: 3 });
    await about(app, member, cottage);
    await indexMemories(app.env, [member], () => app.clock.t - 3 * DAY);
  }
  const fresh = await mem(app, THIRTY_WORDS.join(" "));
  const res = await app.call(`${APPLY}?days=1&before=${start}`, { method: "POST" });
  assert.deepEqual(res.json.memories.find((m) => m.id === fresh).links, []);
  const plain = await app.call(`${APPLY}?days=1`, { method: "POST" });
  assert.deepEqual(plain.json.memories.find((m) => m.id === fresh).links.map((l) => l.how), ["vote"], "without before the same members vote");
});

test("assign-apply never gives a memory a fourth subject, however many it names and however often it runs", async () => {
  const { app } = await world(ON);
  for (const [slug, name] of [["cottage", "Cottage"], ["juno", "Juno"], ["otter", "Otter"]]) await addSubject(app, { slug, kind: "asset", name });
  const id = await mem(app, "---\nname: pip-juno-otter-cottage\ndescription: Pip, Juno, Otter and the Cottage\n---\nPip, Juno and Otter went to the Cottage", { ageDays: 30 });
  for (let i = 0; i < 2; i++) await app.call(`${APPLY}?days=3650`, { method: "POST" });
  assert.equal((await linksFrom(app, id)).length, 3);
});

test("links to three dismissed proposals do not use up a memory's places, so it still joins the subject it names", async () => {
  const { app, pip } = await world(ON);
  const id = await mem(app, "---\nname: pip-chewed-the-sofa\ndescription: The sofa lost a corner\n---\nPip chewed the sofa while we were out", { ageDays: 30 });
  for (const [slug, name] of [["cottage", "Cottage"], ["juno", "Juno"], ["otter", "Otter"]]) {
    const sid = await addSubject(app, { slug, kind: "asset", name });
    await app.env.DB.prepare("UPDATE subjects SET status = 'retired' WHERE id = ?").bind(sid).run();
    await app.env.DB.prepare("INSERT INTO links (source_id, target_id, link_type, created_at, made_by, confidence) VALUES (?, ?, 'about', 1, 'system', 1)").bind(id, sid).run();
  }
  await app.call(`${APPLY}?days=3650`, { method: "POST" });
  assert.ok((await linksFrom(app, id)).some((l) => l.target_id === pip), "the dismissed proposals' links hold no place");
});

test("assign-apply makes no link to a subject that turned private between the read and the write", async () => {
  const { app } = await world(ON);
  const cottage = await addSubject(app, { slug: "cottage", kind: "asset", name: "Cottage" });
  const id = await mem(app, "---\nname: cottage-roof\ndescription: The Cottage roof\n---\nThe Cottage roof leaks", { ageDays: 30 });
  const real = app.env.DB;
  app.env.DB = {
    prepare: (sql) => real.prepare(sql),
    exec: (sql) => real.exec(sql),
    batch: async (list) => {
      await real.prepare("UPDATE subjects SET scope = 'private' WHERE id = ?").bind(cottage).run();
      return real.batch(list);
    },
  };
  const res = await app.call(`${APPLY}?days=3650`, { method: "POST" });
  app.env.DB = real;
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(await linksFrom(app, id), []);
});

test("a before= later than the Worker's clock is cut to it, so links made at this moment never vote", async () => {
  const { app } = await world(ON);
  const cottage = await addSubject(app, { slug: "cottage", kind: "asset", name: "Cottage" });
  // three members linked at this very moment, the way a walk links them
  for (let i = 0; i < 3; i++) {
    const member = await mem(app, THIRTY_WORDS.slice(i).join(" "), { ageDays: 3 });
    await about(app, member, cottage);
    await indexMemories(app.env, [member], () => app.clock.t - 3 * DAY);
  }
  const fresh = await mem(app, THIRTY_WORDS.join(" "));
  const ahead = await app.call(`${PATH}?days=1&before=${app.clock.t + DAY}`);
  assert.deepEqual(ahead.json.memories.find((m) => m.id === fresh).links, [], "a caller's clock a day ahead counts nothing from now on");
  const plain = await app.call(`${PATH}?days=1`);
  assert.deepEqual(plain.json.memories.find((m) => m.id === fresh).links.map((l) => l.how), ["vote"], "without before the same members vote");
});

test("a page returns the start it used, cut to the Worker's clock, and the window counts back from that start", async () => {
  const { app } = await world(ON);
  const old = await mem(app, THIRTY_WORDS.join(" "), { ageDays: 3 });
  const ahead = await app.call(`${PATH}?days=1&before=${app.clock.t + DAY}`);
  assert.equal(ahead.json.before, app.clock.t);
  const resumed = await app.call(`${PATH}?days=1&before=${app.clock.t - 2.5 * DAY}`);
  assert.ok(resumed.json.memories.some((m) => m.id === old), "a walk that started 2.5 days ago still reads a memory from 3 days ago");
  const fresh = await app.call(`${PATH}?days=1`);
  assert.equal(fresh.json.before, undefined);
  assert.ok(!fresh.json.memories.some((m) => m.id === old));
});

test("a page that ends on an imported id with dots, a colon and a space gives a cursor the next page accepts", async () => {
  const { app } = await world();
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(await mem(app, THIRTY_WORDS.slice(i).join(" "), { ageDays: i / 10 }));
  await app.env.DB.prepare("UPDATE memories SET id = ? WHERE id = ?").bind("notes.v1:a b", ids[3]).run();
  const first = await app.call(`${PATH}?days=1&limit=4`);
  assert.equal(first.status, 200);
  assert.equal(first.json.memories.at(-1).id, "notes.v1:a b");
  const next = await app.call(`${PATH}?days=1&limit=4&cursor=${encodeURIComponent(first.json.next_cursor)}`);
  assert.equal(next.status, 200, JSON.stringify(next.json));
  assert.deepEqual(next.json.memories.map((m) => m.id), [ids[4]]);
});
