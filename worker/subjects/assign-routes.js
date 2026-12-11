// GET /admin/subjects/assign-preview. Shows the links assignment WOULD make for recent memories, and writes nothing.
// It works whatever SUBJECTS and SUBJECTS_AUTO say, so a person can see what switching them on would do before doing it.
// POST /admin/subjects/assign-apply walks the same pages and makes those links, the way a new write makes them, with two differences:
// it never links a private subject (it cannot tell which device wrote an old memory, and a private link would hide the memory from a
// device that may not see private subjects), and with before= it counts as neighbour votes only the links made before the walk began,
// so it makes the links the preview showed and a second walk adds nothing. It is how memories saved before a subject existed join it.
// It needs SUBJECTS and SUBJECTS_AUTO on and proposes nothing.
// A page is small because each memory costs about eight subrequests (four to find its neighbours, one to drop cards, three
// to decide), and a request may make 50 on the free plan.
import { createCounters } from "../counters.js";
import { badRequest, conflict, intParam, json } from "../http.js";
import { findNeighbours } from "../write/neighbours.js";
import { LIVE } from "../system.js";
import { afterSubjects } from "./after.js";
import { assignMemory, withoutCards } from "./assign.js";
import { autoOn } from "./auto.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const PAGE_DEFAULT = 3;
export const PAGE_MAX = 4;
const SNIPPET_CHARS = 160;
const ORIGINS = ["capture", "explicit", "import"];
// The id part is any memory id the store accepts (an imported one may hold dots, colons or spaces), so every cursor this route
// gives out parses back. created_at is digits, so the first colon ends it.
const CURSOR = /^(\d{1,16}):([\s\S]{1,64})$/;

const snippetOf = (body) => {
  const text = String(body ?? "").replace(/\s+/g, " ").trim();
  return text.length > SNIPPET_CHARS ? `${text.slice(0, SNIPPET_CHARS - 1)}…` : text;
};

/**
 * GET /admin/subjects/assign-preview?days=7&cursor=&limit=3&before=MS
 * Pages through live captured and explicit memories made in the last days (counted back from before when it is given), newest first.
 * Reply: {ok, days, limit, before?, memories: [{id, name,
 * snippet, links: [{slug, confidence, how}], ambiguous, skipped}], next_cursor}. A memory that is already linked to a
 * subject shows only the links it does not have yet.
 */
export const assignPreview = (c) => assignPage(c, false);

/**
 * POST /admin/subjects/assign-apply?days=3650&cursor=&limit=3&before=MS. The same pages and reply as the preview: links shows the links
 * that were made, and skipped is "error" when the memory failed, so the caller can count it and run again.
 */
export async function assignApply(c) {
  if (!autoOn(c.env)) throw conflict("Linking is off. Set SUBJECTS and SUBJECTS_AUTO to on first.", "subjects_off");
  const counters = createCounters(c.env.DB, c.now);
  try {
    return await assignPage(c, true, counters);
  } finally {
    c.ctx.waitUntil(counters.flush());
  }
}

async function assignPage({ env, url, now, memoryIds }, apply, counters) {
  const days = intParam(url, "days", { min: 1, max: 3650, fallback: 7 });
  // A larger limit is cut to a page the request can afford, so a caller that asks for 50 gets PAGE_MAX and a cursor.
  const limit = Math.min(intParam(url, "limit", { min: 1, max: 1000, fallback: PAGE_DEFAULT }), PAGE_MAX);
  const raw = url.searchParams.get("cursor");
  const cursor = raw ? CURSOR.exec(raw) : null;
  if (raw && !cursor) throw badRequest("cursor is not one this route gave out.");
  // The walk's start, sent on every page, so votes ignore links the walk itself made. The preview takes it too, so both decide alike.
  // It is never later than the Worker's own clock, so a caller whose clock runs ahead cannot make the walk count its own links. The
  // page returns the start it used, and the caller sends that on the next page, so one walk keeps one start however the clocks move.
  const before = url.searchParams.has("before") ? Math.min(intParam(url, "before", { min: 1, max: Number.MAX_SAFE_INTEGER, fallback: now() }), now()) : undefined;
  // The window counts back from the walk's start, so a walk resumed days later still reads the memories its first page would have.
  const since = (before ?? now()) - days * DAY_MS;
  const { results } = await env.DB.prepare(
    `SELECT id, name, description, body, project, created_at FROM memories
     WHERE ${LIVE} AND origin IN (${ORIGINS.map(() => "?").join(", ")}) AND created_at >= ?${cursor ? " AND (created_at < ? OR (created_at = ? AND id < ?))" : ""}
     ORDER BY created_at DESC, id DESC LIMIT ?`,
  ).bind(...ORIGINS, since, ...(cursor ? [Number(cursor[1]), Number(cursor[1]), cursor[2]] : []), limit + 1).all();
  const page = results.slice(0, limit);

  const memories = [];
  for (const m of page) {
    const entry = { id: m.id, name: m.name, snippet: snippetOf(m.body || m.description), links: [], ambiguous: [], skipped: null };
    try {
      // The memory is in the index already, so it is its own nearest neighbour. assignMemory leaves it out.
      const found = await findNeighbours(env, { name: m.name, description: m.description, body: m.body, content: [m.description, m.body].join("\n") }, now, 10, m.project ?? "");
      const neighbours = await withoutCards(env, found.filter((n) => n.id !== m.id));
      const content = [m.description, m.body].filter(Boolean).join("\n");
      if (apply) {
        const done = await afterSubjects(env, { id: m.id, content, name: m.name ?? "", neighbours, origin: "capture", actor: { kind: "admin", id: "admin" }, now, counters, backfill: { votesBefore: before } });
        entry.links = done.made.map((l) => ({ slug: l.slug, confidence: l.confidence, how: l.how }));
        entry.ambiguous = done.ambiguous;
        if (done.failed) entry.skipped = "error";
      } else {
        const result = await assignMemory(env, { id: m.id, content, name: m.name ?? "", neighbours, origin: "capture", now, dry: true, sharedOnly: true, votesBefore: before });
        entry.links = result.links.map((l) => ({ slug: l.slug, confidence: l.confidence, how: l.how }));
        entry.ambiguous = result.ambiguous;
        entry.skipped = result.skipped;
      }
    } catch {
      entry.skipped = "error";
    }
    memories.push(entry);
  }
  memoryIds.push(...page.map((m) => m.id));
  const last = page.at(-1);
  return json({ ok: true, days, limit, ...(before === undefined ? {} : { before }), memories, next_cursor: results.length > limit ? `${last.created_at}:${last.id}` : null });
}

// A memory with no about link to a subject in use. A link to a proposed or retired shared subject, or to one whose card is in the trash,
// does not count, and a subject card is never one. A link to a private subject counts whatever its status, as in clustering's CANDIDATES:
// retiring keeps it private, and offering its member to a shared subject would show the memory to devices kept from private subjects.
const UNLINKED = `${LIVE} AND origin IN (${ORIGINS.map(() => "?").join(", ")})
  AND NOT EXISTS (SELECT 1 FROM subjects c WHERE c.id = m.id)
  AND NOT EXISTS (SELECT 1 FROM links l JOIN subjects s ON s.id = l.target_id JOIN memories card ON card.id = s.id
    WHERE l.source_id = m.id AND l.link_type = 'about' AND (s.scope = 'private' OR (s.status IN ('active', 'stale') AND card.deleted_at IS NULL)))`;
export const UNLINKED_PAGE = 200;
const EXCERPT = 300; // characters of a name, description, project or tag on an unlinked page
const MAX_TAGS_SHOWN = 20; // tags of one memory on an unlinked page, first by name

// The unlinked cursor carries the window's start with the last row, so a later page reads the same window however long the person
// took, and is base64url so any id survives being printed and pasted.
const b64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (s) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));
const unlinkedCursor = (since, days, row) => `u1.${b64(JSON.stringify([since, row.created_at, row.id, days]))}`;
function readUnlinkedCursor(raw) {
  try {
    const [since, at, id, days] = JSON.parse(unb64(raw.slice(3)));
    if (raw.startsWith("u1.") && [since, at, days].every(Number.isSafeInteger) && typeof id === "string" && id.length <= 64) return { since, at, id, days };
  } catch {}
  throw badRequest("cursor is not one this route gave out.");
}

/**
 * GET /admin/subjects/unlinked?days=3650&cursor=&limit=200. A cursor keeps the window of the page that gave it out, and days is ignored with one. The memories a grouping run in a session reads: live captured, explicit and
 * imported memories with no subject in use, newest first, as name, description, tags and project. Admin only, because whether a memory
 * has a subject would tell a device that cannot see private subjects which memories have a private one.
 * Reply: {ok, days, limit, memories: [{id, name, description, project, tags, created_at}], next_cursor, count, since_group: {at, count}}.
 * count is every unlinked memory in the window. since_group counts those in the window saved after the newest about link a person made
 * to a subject in use, which is when the last grouping run ended, or is null when a person never made one. Both counts scan the store, so
 * only the first page (no cursor) carries them, and later pages say null.
 */
export async function unlinkedPage({ env, url, now, memoryIds }) {
  const limit = intParam(url, "limit", { min: 1, max: 500, fallback: UNLINKED_PAGE });
  const raw = url.searchParams.get("cursor");
  const cursor = raw ? readUnlinkedCursor(raw) : null;
  const days = cursor ? cursor.days : intParam(url, "days", { min: 1, max: 3650, fallback: 3650 });
  const since = cursor ? cursor.since : now() - days * DAY_MS;
  const { results: rows } = await env.DB.prepare(
    // Excerpts, not whole fields: an imported memory has no cap on them, and a page is read to propose groups, not to show a memory.
    `SELECT m.id, substr(m.name, 1, ${EXCERPT}) AS name, substr(m.description, 1, ${EXCERPT}) AS description, substr(m.project, 1, ${EXCERPT}) AS project, m.created_at FROM memories m
     WHERE ${UNLINKED} AND m.created_at >= ?${cursor ? " AND (m.created_at < ? OR (m.created_at = ? AND m.id < ?))" : ""}
     ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
  ).bind(...ORIGINS, since, ...(cursor ? [cursor.at, cursor.at, cursor.id] : []), limit + 1).all();
  const page = rows.slice(0, limit);
  const tags = new Map(page.map((m) => [m.id, []]));
  if (page.length) {
    // One JSON bind, since D1 takes at most 100 bound parameters and a page holds up to 500 rows.
    const { results } = await env.DB.prepare(
      `SELECT memory_id, tag FROM (SELECT memory_id, substr(tag, 1, ${EXCERPT}) AS tag, ROW_NUMBER() OVER (PARTITION BY memory_id ORDER BY tag) AS n
         FROM memory_tags WHERE memory_id IN (SELECT value FROM json_each(?))) WHERE n <= ${MAX_TAGS_SHOWN}`,
    ).bind(JSON.stringify(page.map((m) => m.id))).all();
    for (const r of results) tags.get(r.memory_id)?.push(r.tag);
  }
  const memories = page.map((m) => ({ id: m.id, name: m.name, description: m.description, project: m.project, tags: tags.get(m.id).sort(), created_at: m.created_at }));
  memoryIds.push(...memories.map((m) => m.id));
  const tail = rows.length > limit ? memories.at(-1) : null;
  const next_cursor = tail ? unlinkedCursor(since, days, tail) : null;
  if (cursor) return json({ ok: true, days, limit, memories, next_cursor, count: null, since_group: null });
  const [total, last] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM memories m WHERE ${UNLINKED} AND m.created_at >= ?`).bind(...ORIGINS, since),
    env.DB.prepare(
      `SELECT MAX(l.created_at) AS at FROM links l JOIN subjects s ON s.id = l.target_id JOIN memories card ON card.id = s.id
       WHERE l.link_type = 'about' AND l.made_by <> 'system' AND s.status IN ('active', 'stale') AND card.deleted_at IS NULL`,
    ),
  ]);
  const at = last.results[0]?.at ?? null;
  const after = at === null ? null : (await env.DB.prepare(`SELECT COUNT(*) AS n FROM memories m WHERE ${UNLINKED} AND m.created_at > ? AND m.created_at >= ?`).bind(...ORIGINS, at, since).first()).n;
  return json({ ok: true, days, limit, memories, next_cursor, count: total.results[0].n, since_group: at === null ? null : { at, count: after } });
}
