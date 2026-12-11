// POST /subject/fold: one subject's members and aliases move to another, and the first is retired, in one batch. All names are invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./helpers/app.js";
import { addSubject, about, device } from "./helpers/subjects.js";
import { parseMemory } from "../memory/parse.js";
import { createStore } from "../memory/store.js";

const mem = async (app, name) => (await createStore(app.env.DB, () => app.clock.t).create({ ...(await parseMemory(`---\nname: ${name}\ndescription: About ${name}\n---\nBody of ${name}`)), origin: "capture" })).id;
const fold = (app, from, into, opts = {}) => app.call("/subject/fold", { method: "POST", body: { from, into }, ...opts });
const row = async (app, id) => ({ ...(await app.env.DB.prepare("SELECT status, scope, aliases FROM subjects WHERE id = ?").bind(id).first()) });
const linksTo = async (app, id) => (await app.env.DB.prepare("SELECT source_id, made_by, confidence, created_at FROM links WHERE target_id = ? AND link_type = 'about' ORDER BY source_id").bind(id).all()).results.map((r) => ({ ...r }));
const aliases = (app, id, list) => app.env.DB.prepare("UPDATE subjects SET aliases = ? WHERE id = ?").bind(JSON.stringify(list), id).run();

async function world(scope = "shared") {
  const app = await createApp();
  const play = await addSubject(app, { slug: "play", kind: "topic", scope });
  const mm = await addSubject(app, { slug: "mm", kind: "product", scope });
  await aliases(app, play, ["google play"]);
  await aliases(app, mm, ["mm app"]);
  return { app, play, mm };
}

test("fold copies every member link with its author and time, moves the aliases and retires FROM", async () => {
  const { app, play, mm } = await world();
  const t0 = app.clock.t;
  const a = await mem(app, "a");
  const b = await mem(app, "b");
  await about(app, a, play);
  await app.env.DB.prepare("INSERT INTO links (source_id, target_id, link_type, made_by, confidence, created_at) VALUES (?, ?, 'about', 'system', 0.8, ?)").bind(b, play, t0 - 5).run();
  app.clock.t += 1000;
  const res = await fold(app, "play", "mm");
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual([res.json.moved, res.json.aliases], [2, ["google play"]]);
  assert.deepEqual(await linksTo(app, mm), (await linksTo(app, play)), "same members, same authors, same times");
  assert.deepEqual((await linksTo(app, mm)).find((l) => l.source_id === b), { source_id: b, made_by: "system", confidence: 0.8, created_at: t0 - 5 }, "a system link stays the system's, so it is not a grouping run");
  assert.deepEqual(await row(app, play), { status: "retired", scope: "shared", aliases: '["google play"]' });
  assert.deepEqual(JSON.parse((await row(app, mm)).aliases), ["mm app", "google play"]);
});

test("fold moves more members than a subject read can list", async () => {
  const { app, play, mm } = await world();
  for (let i = 0; i < 230; i++) await about(app, await mem(app, `n${i}`), play);
  const res = await fold(app, "play", "mm");
  assert.equal(res.json.moved, 230);
  assert.equal((await linksTo(app, mm)).length, 230);
});

test("a subject whose scope changes between the read and the write is not folded, and nothing changes", async () => {
  const { app, play, mm } = await world("private");
  await about(app, await mem(app, "secret-ish"), play);
  const realBatch = app.env.DB.batch.bind(app.env.DB);
  app.env.DB.batch = async (statements) => {
    app.env.DB.batch = realBatch;
    await app.env.DB.prepare("UPDATE subjects SET scope = 'shared' WHERE id = ?").bind(mm).run(); // the owner shares INTO mid fold
    return realBatch(statements);
  };
  const res = await fold(app, "play", "mm");
  assert.equal(res.status, 409);
  assert.equal(res.json.code, "stale_update");
  assert.deepEqual(await linksTo(app, mm), [], "no private member reached the shared subject");
  assert.deepEqual(await row(app, play), { status: "active", scope: "private", aliases: '["google play"]' });
  assert.deepEqual(JSON.parse((await row(app, mm)).aliases), ["mm app"], "no private alias reached it either");
});

test("FROM turning private mid fold stops it too", async () => {
  const { app, play, mm } = await world();
  await about(app, await mem(app, "x"), play);
  const realBatch = app.env.DB.batch.bind(app.env.DB);
  app.env.DB.batch = async (statements) => {
    app.env.DB.batch = realBatch;
    await app.env.DB.prepare("UPDATE subjects SET scope = 'private' WHERE id = ?").bind(play).run();
    return realBatch(statements);
  };
  assert.equal((await fold(app, "play", "mm")).status, 409);
  assert.deepEqual(await linksTo(app, mm), []);
});

test("fold refuses mixed scopes, a subject not in use, the same subject and too many aliases, before writing anything", async () => {
  const { app, play, mm } = await world();
  const pip = await addSubject(app, { slug: "pip", kind: "pet", scope: "private" });
  const gone = await addSubject(app, { slug: "gone", status: "retired" });
  await about(app, await mem(app, "y"), play);
  const full = await addSubject(app, { slug: "full" });
  await aliases(app, full, Array.from({ length: 20 }, (_, i) => `a${i}`));
  for (const [from, into, status, code] of [["pip", "mm", 409, "scope_mismatch"], ["play", "gone", 409, "not_in_use"], ["mm", "mm", 400, "same_subject"], ["play", "full", 400, "bad_alias"], ["play", "nobody", 404, undefined]]) {
    const res = await fold(app, from, into);
    assert.equal(res.status, status, `${from} into ${into}`);
    if (code) assert.equal(res.json.code, code);
  }
  for (const id of [pip, gone, full, mm]) assert.deepEqual(await linksTo(app, id), []);
  assert.equal((await row(app, play)).status, "active");
});

test("a link the person removed from INTO is not made again by a fold", async () => {
  const { app, play, mm } = await world();
  const a = await mem(app, "a");
  await about(app, a, play);
  await app.env.DB.prepare("INSERT INTO link_rejections (source_id, target_id, link_type, created_at) VALUES (?, ?, 'about', ?)").bind(a, mm, app.clock.t).run();
  assert.equal((await fold(app, "play", "mm")).json.moved, 0);
});

test("a device token may not fold", async () => {
  const { app } = await world();
  const d = await device(app, { allowPrivate: true });
  assert.equal((await fold(app, "play", "mm", { token: d.token })).status, 403);
});

test("a subject whose card is still pending is a proposal, so fold refuses it, before the read and inside the batch", async () => {
  const { app, play, mm } = await world();
  await about(app, await mem(app, "p"), play);
  await app.env.DB.prepare("UPDATE memories SET status = 'pending' WHERE id = ?").bind(play).run();
  const res = await fold(app, "play", "mm");
  assert.deepEqual([res.status, res.json.code], [409, "not_in_use"]);
  await app.env.DB.prepare("UPDATE memories SET status = 'active' WHERE id = ?").bind(play).run();
  const realBatch = app.env.DB.batch.bind(app.env.DB);
  app.env.DB.batch = async (statements) => {
    app.env.DB.batch = realBatch;
    await app.env.DB.prepare("UPDATE memories SET status = 'pending' WHERE id = ?").bind(play).run();
    return realBatch(statements);
  };
  assert.equal((await fold(app, "play", "mm")).status, 409);
  assert.deepEqual(await linksTo(app, mm), []);
});

test("a member the person linked to FROM gets a person's link on INTO, even where the system had linked it there", async () => {
  const { app, play, mm } = await world();
  const a = await mem(app, "a");
  await about(app, a, play);
  await app.env.DB.prepare("INSERT INTO links (source_id, target_id, link_type, made_by, confidence, created_at) VALUES (?, ?, 'about', 'system', 0.7, ?)").bind(a, mm, app.clock.t).run();
  assert.equal((await fold(app, "play", "mm")).status, 200);
  assert.deepEqual((await linksTo(app, mm)).map((l) => [l.made_by, l.confidence]), [["user", null]]);
});

test("a system link taken over by a fold carries the person's time, so the grouping watermark does not move", async () => {
  const { app, play, mm } = await world();
  const t0 = app.clock.t;
  const a = await mem(app, "a");
  app.clock.t = t0 - 10_000;
  await about(app, a, play);
  app.clock.t = t0;
  await app.env.DB.prepare("INSERT INTO links (source_id, target_id, link_type, made_by, confidence, created_at) VALUES (?, ?, 'about', 'system', 0.7, ?)").bind(a, mm, t0 - 5).run();
  await fold(app, "play", "mm");
  assert.equal((await linksTo(app, mm))[0].created_at, t0 - 10_000);
  assert.equal((await app.call("/admin/subjects/unlinked")).json.since_group.at, t0 - 10_000);
});

test("fold slugs that are not strings are a 400, not a 500", async () => {
  const { app } = await world();
  for (const body of [{ from: ["play"], into: "mm" }, { from: "play", into: { slug: "mm" } }, {}]) {
    assert.equal((await app.call("/subject/fold", { method: "POST", body })).status, 400, JSON.stringify(body));
  }
});
