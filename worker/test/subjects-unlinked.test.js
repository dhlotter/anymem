// GET /admin/subjects/unlinked: the memories a grouping run in a session reads. All names are invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./helpers/app.js";
import { addSubject, about, device } from "./helpers/subjects.js";
import { parseMemory } from "../memory/parse.js";
import { createStore } from "../memory/store.js";

const DAY = 24 * 60 * 60 * 1000;
const PATH = "/admin/subjects/unlinked";

async function mem(app, name, { origin = "capture", ageDays = 0, tags = [] } = {}) {
  const parsed = await parseMemory(`---\nname: ${name}\ndescription: About ${name}\n---\nBody of ${name}`);
  const at = app.clock.t - ageDays * DAY;
  const id = (await createStore(app.env.DB, () => at).create({ ...parsed, origin })).id;
  for (const tag of tags) await app.env.DB.prepare("INSERT INTO memory_tags (memory_id, tag) VALUES (?, ?)").bind(id, tag).run();
  return id;
}

test("only the admin token may read it", async () => {
  const app = await createApp();
  const d = await device(app, { allowPrivate: true });
  assert.equal((await app.call(PATH, { token: d.token })).status, 403);
  assert.equal((await app.call(PATH, { token: null })).status, 401);
  const empty = await app.call(PATH);
  assert.equal(empty.status, 200);
  assert.deepEqual([empty.json.count, empty.json.since_group], [0, null], "a person never linked anything");
});

test("it lists memories with no subject in use, newest first, and leaves out cards, linked memories and system ones", async () => {
  const app = await createApp();
  const pip = await addSubject(app, { slug: "pip", kind: "pet", name: "Pip" });
  const gone = await addSubject(app, { slug: "old", status: "retired" });
  const linked = await mem(app, "pip-at-the-vet", { ageDays: 1 });
  await about(app, linked, pip);
  const onRetired = await mem(app, "old-thing", { ageDays: 2 });
  await about(app, onRetired, gone);
  const older = await mem(app, "play-console-review", { ageDays: 3, tags: ["release"] });
  const newer = await mem(app, "brevo-smtp", { ageDays: 0 });
  await mem(app, "system-note", { origin: "system" });
  const res = await app.call(PATH);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.memories.map((m) => m.id), [newer, onRetired, older]);
  assert.deepEqual(res.json.memories[2].tags, ["release"]);
  assert.equal(res.json.memories[0].description, "About brevo-smtp");
  assert.equal(res.json.count, 3);
  assert.equal(res.json.next_cursor, null);
  assert.equal(res.json.since_group.count, 0, "nothing came after the link to pip");
});

test("pages follow the cursor and days limits the window", async () => {
  const app = await createApp();
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(await mem(app, `note-${i}`, { ageDays: i }));
  const first = await app.call(`${PATH}?limit=2`);
  assert.deepEqual(first.json.memories.map((m) => m.id), ids.slice(0, 2));
  const second = await app.call(`${PATH}?limit=2&cursor=${encodeURIComponent(first.json.next_cursor)}`);
  assert.deepEqual(second.json.memories.map((m) => m.id), ids.slice(2, 4));
  assert.equal(first.json.count, 5);
  const recent = await app.call(`${PATH}?days=1`);
  assert.equal(recent.json.count, 2, "today and one day back");
  assert.equal((await app.call(`${PATH}?cursor=nonsense`)).status, 400);
});

test("since_group counts what came after the newest subject link a person made", async () => {
  const app = await createApp();
  const pip = await addSubject(app, { slug: "pip", kind: "pet", name: "Pip" });
  const grouped = await mem(app, "pip-walks", { ageDays: 2 });
  await mem(app, "before-the-run", { ageDays: 2 });
  app.clock.t -= DAY;
  await about(app, grouped, pip);
  app.clock.t += DAY;
  await mem(app, "after-the-run");
  const res = await app.call(PATH);
  assert.equal(res.json.since_group.count, 1);
  assert.equal(res.json.count, 2);
});

test("a member of a retired private subject is not offered, and a subject whose card is in the trash is not in use", async () => {
  const app = await createApp();
  const secret = await addSubject(app, { slug: "secret", scope: "private", status: "retired" });
  const hidden = await mem(app, "private-thing", { ageDays: 1 });
  await about(app, hidden, secret);
  const trashed = await addSubject(app, { slug: "trashed" });
  await app.env.DB.prepare("UPDATE memories SET deleted_at = ? WHERE id = ?").bind(app.clock.t, trashed).run();
  const orphan = await mem(app, "on-a-trashed-subject", { ageDays: 2 });
  await app.env.DB.prepare("INSERT INTO links (source_id, target_id, link_type, made_by, created_at) VALUES (?, ?, 'about', 'user', ?)").bind(orphan, trashed, app.clock.t).run();
  const card = await mem(app, "a-card-written-by-capture", { ageDays: 3 });
  await app.env.DB.prepare("INSERT INTO subjects (id, slug, kind, status, scope, fields, aliases, created_at, updated_at) VALUES (?, 'carded', 'topic', 'active', 'shared', '{}', '[]', ?, ?)")
    .bind(card, app.clock.t, app.clock.t).run();
  const res = await app.call(PATH);
  assert.deepEqual(res.json.memories.map((m) => m.id), [orphan]);
  assert.equal(res.json.count, 1);
});

test("since_group ignores system links and links to retired subjects, and stays inside the days window", async () => {
  const app = await createApp();
  const t0 = app.clock.t;
  const pip = await addSubject(app, { slug: "pip", kind: "pet", name: "Pip" });
  const old = await addSubject(app, { slug: "old", status: "retired" });
  const grouped = await mem(app, "pip-walks", { ageDays: 30 });
  app.clock.t = t0 - 20 * DAY;
  await about(app, grouped, pip);
  app.clock.t = t0;
  for (let i = 0; i < 3; i++) await mem(app, `later-${i}`, { ageDays: 10 + i });
  await mem(app, "this-week", { ageDays: 1 });
  app.clock.t = t0 - 5 * DAY;
  const sys = await mem(app, "system-linked");
  await app.env.DB.prepare("INSERT INTO links (source_id, target_id, link_type, made_by, created_at) VALUES (?, ?, 'about', 'system', ?)").bind(sys, pip, app.clock.t).run();
  const onOld = await mem(app, "on-retired");
  await about(app, onOld, old);
  app.clock.t = t0;
  const all = await app.call(PATH);
  assert.equal(all.json.since_group.at, t0 - 20 * DAY, "the newest person link to a subject in use");
  assert.deepEqual([all.json.count, all.json.since_group.count], [5, 5]);
  const week = await app.call(`${PATH}?days=7`);
  assert.deepEqual([week.json.count, week.json.since_group.count], [2, 2], "the count since the run stays inside the window");
});

test("two memories saved at the same moment page across the cursor, and only the first page carries the counts", async () => {
  const app = await createApp();
  const a = await mem(app, "same-moment-a");
  const b = await mem(app, "same-moment-b");
  const first = await app.call(`${PATH}?limit=1`);
  const second = await app.call(`${PATH}?limit=1&cursor=${encodeURIComponent(first.json.next_cursor)}`);
  assert.deepEqual([...first.json.memories, ...second.json.memories].map((m) => m.id).sort(), [a, b].sort());
  assert.equal(first.json.count, 2);
  assert.deepEqual([second.json.count, second.json.since_group, second.json.next_cursor], [null, null, null]);
});

test("a page of more than 100 memories reads its tags in one bind, within D1's limit of 100 parameters", async () => {
  const app = await createApp();
  for (let i = 0; i < 101; i++) await mem(app, `bulk-${i}`, { tags: i === 0 ? ["release"] : [] });
  const res = await app.call(`${PATH}?limit=150`);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.memories.length, 101);
  assert.deepEqual(res.json.memories.flatMap((m) => m.tags), ["release"]);
});

test("a cursor keeps its page's window, even when days is left off or the clock moved on", async () => {
  const app = await createApp();
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push(await mem(app, `week-${i}`, { ageDays: i * 2 }));
  await mem(app, "outside", { ageDays: 20 });
  const first = await app.call(`${PATH}?days=7&limit=2`);
  assert.deepEqual(first.json.memories.map((m) => m.id), ids.slice(0, 2));
  app.clock.t += 3 * DAY; // the run paused for the person's yes
  const second = await app.call(`${PATH}?limit=2&cursor=${encodeURIComponent(first.json.next_cursor)}`);
  assert.deepEqual(second.json.memories.map((m) => m.id), ids.slice(2, 4), "the 6 day old memory is still read, the 20 day old one is not");
  assert.equal(second.json.days, 7, "the page says the window it read");
  assert.equal((await app.call(`${PATH}?days=0&cursor=${encodeURIComponent(first.json.next_cursor)}`)).status, 200, "days is not read with a cursor");
  assert.equal(second.json.next_cursor, null);
});

test("a cursor survives an id with spaces and control characters, and is printable", async () => {
  const app = await createApp();
  const odd = "imp ort\u0007ed";
  const parsed = await parseMemory("---\nname: odd\ndescription: Odd\n---\nBody");
  await createStore(app.env.DB, () => app.clock.t).create({ ...parsed, id: odd, origin: "import" });
  const after = await mem(app, "same-time");
  const first = await app.call(`${PATH}?limit=1`);
  assert.match(first.json.next_cursor, /^u1\.[A-Za-z0-9_-]+$/);
  const second = await app.call(`${PATH}?limit=1&cursor=${encodeURIComponent(first.json.next_cursor)}`);
  assert.deepEqual([...first.json.memories, ...second.json.memories].map((m) => m.id).sort(), [after, odd].sort());
});

test("a person's link to a subject whose card is in the trash does not set the grouping watermark", async () => {
  const app = await createApp();
  const t0 = app.clock.t;
  const pip = await addSubject(app, { slug: "pip", kind: "pet", name: "Pip" });
  const grouped = await mem(app, "pip-walks", { ageDays: 10 });
  app.clock.t = t0 - 5 * DAY;
  await about(app, grouped, pip);
  app.clock.t = t0;
  await app.env.DB.prepare("UPDATE memories SET deleted_at = ? WHERE id = ?").bind(t0, pip).run();
  await mem(app, "loose", { ageDays: 1 });
  const res = await app.call(PATH);
  assert.equal(res.json.since_group, null, "no person link to a subject in use");
});

test("a page carries excerpts, not whole fields, so an imported memory with huge metadata cannot blow the page", async () => {
  const app = await createApp();
  const id = await mem(app, "big", { tags: ["t".repeat(400)] });
  await app.env.DB.prepare("UPDATE memories SET description = ? WHERE id = ?").bind("d".repeat(100_000), id).run();
  const res = await app.call(PATH);
  assert.equal(res.json.memories[0].description.length, 300);
  assert.equal(res.json.memories[0].tags[0].length, 300);
});

test("a page shows at most 20 tags of one memory", async () => {
  const app = await createApp();
  await mem(app, "many-tags", { tags: Array.from({ length: 25 }, (_, i) => `t${String(i).padStart(2, "0")}`) });
  const res = await app.call(PATH);
  assert.equal(res.json.memories[0].tags.length, 20);
});
