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
