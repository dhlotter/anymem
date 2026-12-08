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
