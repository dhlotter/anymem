// Taking a brief away at once. A brief is text a model wrote from the memories its card cites (the derived_from links). When
// one of those memories stops being allowed to feed it, the text must be gone for a device that may not see it at the moment
// that happens, not at the next nightly run. A cited memory stops being allowed when it is trashed, replaced, or joins a private
// subject (a shared card must never keep text from a private subject's member).
//
// clearCiting blanks every card that cites the memories it is given. clearIneligible finds the cards that cite a memory that is
// no longer allowed, and blanks them. The nightly step runs the second as a backup for everything the first did not see.
//
// "Blanked" means all of these in one batch: the card has no brief, its derived_from links are gone, the subject is stale with the
// reason members_changed and no build time, and every older version of the card that holds brief text is deleted, so the old
// text cannot be read through the history or an earlier version either. The questions the model wrote about the old text go too
// (rows, search text and vectors), and the card is indexed again, because its other vectors carry the old text. A pin does not protect a brief (text that must go goes), a retired subject is cleared too, and none of it
// depends on SUBJECTS_AUTO or on SUBJECTS_BRIEFS, because the text may have been built under either earlier.
import { auditStatement } from "../audit.js";
import { dropCapsule } from "../capsule.js";
import { createStore, FTS_INSERT } from "../memory/store.js";
import { vectorIdFits } from "../search/chunk.js";
import { indexMemories } from "../search/indexer.js";
import { withBrief } from "./brief.js";
import { IN_PRIVATE } from "./private.js";

/** The stale_reason of a subject whose brief was blanked because the members it came from changed. */
export const CLEARED = "members_changed";
/** At most this many cards are blanked in one nightly pass, so the pass stays inside its budget. The next night does the rest. */
export const MAX_CLEARS = 20;
/** One card is tried this many times when edits keep landing on it. Then a strict caller fails, and the others leave it to the nightly step: until then the private rule hides a card that cites a private member. */
const MAX_TRIES = 3;
/** What blanking one card costs: the read of the card, and the one batch that writes it. Removing the question vectors and indexing come after. */
export const CLEAR_COST = 2;
/**
 * SQL that deletes the versions of a card written since its brief was built (bind the card id): the built text, and any edit made on
 * top of it. Run it in the batch that replaces the brief, before the derived_from links go: the links are the only way a later clear
 * finds the card, so text left in the history would stay readable after its memory is forgotten or made private, and an undo could bring
 * it back. The links carry the revision of the card that the build wrote, so what a person wrote before it stays, however many builds follow.
 */
export const DROP_BUILT_TEXT_SQL = `DELETE FROM memory_versions WHERE memory_id = ? 
  AND json_extract(snapshot, '$.updated_at') >= (SELECT MIN(created_at) FROM links WHERE source_id = memory_versions.memory_id AND link_type = 'derived_from')`;
// The ids of the vectors the model's questions about a card have, read with the card.
const QUESTION_VECTORS = (c) => `(SELECT json_group_array(k.vector_id) FROM memory_keys k WHERE k.memory_id = ${c} AND k.key_type = 'question' AND k.vector_id IS NOT NULL)`;

/** The audit row of one system action on a subject. The script column keeps letters, digits and . : - only, so the check names use dots. */
export function auditRow(now, { route, ok, how, ids, started }) {
  return {
    ts: now(),
    actor: { kind: "system", id: "brief" },
    harness: "system",
    script: `how:${how}`.replace(/_/g, "."),
    method: "SYSTEM",
    route,
    status: ok ? 200 : 500,
    durationMs: now() - started,
    memoryIds: ids,
  };
}

/**
 * The cards that must be blanked, from a query kept as text so that the write can ask it again. With an id only that card, so the answer never depends on a limit.
 * @typedef {{sql: string, binds: any[]}} Due
 */
const read = async (db, due, { id, limit } = {}) =>
  (await db.prepare(`SELECT * FROM (${due.sql})${id ? " WHERE id = ?" : ""} ORDER BY id${limit === undefined ? "" : " LIMIT ?"}`).bind(...due.binds, ...(id ? [id] : []), ...(limit === undefined ? [] : [limit])).all()).results;

/**
 * Blank one card in one batch. The card must be as it was read and must still be due, both checked in the batch, so an edit that landed
 * since is never blanked unread, and neither is a brief that became valid again. A NULL updated_at is refused and rolls the batch back.
 * @returns {Promise<void>}
 */
async function blank(env, { now, store }, due, card, why, ids) {
  const started = now();
  // A card edited by hand may have lost its frontmatter. The card is then made again with the frontmatter it needs.
  const content = withBrief(card.content, "") ?? `---\nname: ${card.slug}\ndescription: ${card.description}\nmetadata:\n  type: project\n---\n\n`;
  const at = now();
  await store.update({
    id: card.id,
    content,
    ifUpdatedAt: card.updated_at,
    reason: "brief",
    quiet: true,
    extra: [
      env.DB.prepare(`UPDATE memories SET updated_at = CASE WHEN EXISTS (SELECT 1 FROM (${due.sql}) due WHERE due.id = memories.id) THEN updated_at ELSE NULL END WHERE id = ?`).bind(...due.binds, card.id),
      env.DB.prepare("DELETE FROM links WHERE source_id = ? AND link_type = 'derived_from'").bind(card.id),
      // Every earlier version whose text is not empty holds some brief, the one just replaced included (it is written in this batch, before
      // these statements). The history shows the versions that are left, and an earlier version cannot be read back to get the text.
      // The likely questions were written from the old text and are searched with it, so they go too: rows, then the search text is made again.
      env.DB.prepare("DELETE FROM memory_keys WHERE memory_id = ? AND key_type = 'question'").bind(card.id),
      env.DB.prepare("DELETE FROM memory_fts WHERE memory_id = ?").bind(card.id),
      env.DB.prepare(FTS_INSERT).bind(card.id),
      env.DB.prepare("DELETE FROM memory_versions WHERE memory_id = ? AND TRIM(COALESCE(json_extract(snapshot, '$.body'), '')) <> ''").bind(card.id),
      // A card can be a section of the capsule, whose cache holds its text. The request only names the memory it is about, not the card.
      ...dropCapsule(env.DB, card.id),
      // A retired subject keeps its status, and the change time only moves when the status does, as everywhere else.
      env.DB
        .prepare(
          `UPDATE subjects SET built_at = NULL, member_hash = '',
             stale_reason = CASE WHEN status IN ('active', 'stale') THEN ? ELSE stale_reason END,
             updated_at = CASE WHEN status = 'active' THEN ? ELSE updated_at END,
             status = CASE WHEN status IN ('active', 'stale') THEN 'stale' ELSE status END
           WHERE id = ?`,
        )
        .bind(CLEARED, at, card.id),
      auditStatement(env.DB, auditRow(now, { route: "brief.clear", ok: true, how: why, ids: [card.id, ...ids], started })),
    ],
  });
}

/**
 * Blank these cards, then bring their search keys and vectors up to date. With ctx the indexing runs after the reply, without it
 * (the nightly step) it is waited for. A card that cannot be blanked is logged and the others still are. With strict the error is
 * thrown at the end (after the others were tried), for a request that must fail rather than leave text readable that should be gone.
 * An edit or a rebuild that lands between the read of a card and its blanking is never overwritten. The query runs again for that card then, and
 * it is blanked only when it is still due: a person's own brief, or a build that no longer cites the memory, stays.
 * @param {{DB: any}} env
 * @param {Due} due
 * @param {{id: string, slug: string, description: string, content: string, updated_at: number, qvec?: string}[]} cards what the query answered
 * @param {{now: () => number, ctx?: {waitUntil: (p: Promise<any>) => void}, why: string, ids?: string[], room?: () => boolean, strict?: boolean}} f room says whether there is budget for one more card
 * @returns {Promise<string[]>} the ids of the cards that were blanked
 */
async function clearCards(env, due, cards, { now, ctx, why, ids = [], room = () => true, strict = false }) {
  const store = createStore(env.DB, now);
  const done = [];
  let failure = null;
  for (let card of cards) {
    if (!room()) break;
    try {
      for (let tries = 1; card; tries++) {
        try {
          await blank(env, { now, store }, due, card, why, ids);
          break;
        } catch (err) {
          if (err?.status !== 409 || tries === MAX_TRIES || !room()) throw err;
          [card] = await read(env.DB, due, { id: card.id });
          // Asked again after the read, so a retry leaves the caller the same allowance as a first try.
          if (card && !room()) throw err;
        }
      }
      if (!card) continue;
      done.push(card.id);
      // The vectors of the questions are not in the key rows any more, so nothing else would ever delete them.
      const vectors = JSON.parse(card.qvec ?? "[]").filter((v) => typeof v === "string" && vectorIdFits(v));
      if (vectors.length) await env.VECTORIZE.deleteByIds(vectors).catch(() => console.error("vector delete failed"));
    } catch (err) {
      console.error("brief clear failed", err?.name);
      failure ??= err;
    }
  }
  if (done.length) {
    const index = indexMemories(env, done, now).catch(() => console.error("indexing failed"));
    if (ctx) ctx.waitUntil(index);
    else await index;
  }
  if (strict && failure) throw failure;
  return done;
}

// The cards that cite these memories (ids is a JSON list). With a target, only when that subject is private and both ends are live, so a link that will be refused clears nothing.
// With after the change has already happened, so a card is due only while the memory may really not feed it: a change that was taken back
// before the write leaves the brief alone.
const citing = (ids, { sharedOnly, target, after }) => ({
  sql: `SELECT DISTINCT s.id, s.slug, c.description, c.content, c.updated_at, ${QUESTION_VECTORS("s.id")} AS qvec FROM links l JOIN subjects s ON s.id = l.source_id JOIN memories c ON c.id = s.id LEFT JOIN memories m ON m.id = l.target_id
       WHERE l.link_type = 'derived_from' AND l.target_id IN (SELECT value FROM json_each(?))${after ? ` AND (m.status = 'deprecated' OR ${NOT_ALLOWED})` : ""}${sharedOnly ? " AND s.scope <> 'private'" : ""}${target ? " AND m.deleted_at IS NULL AND EXISTS (SELECT 1 FROM subjects p JOIN memories pc ON pc.id = p.id WHERE p.id = ? AND p.scope = 'private' AND pc.deleted_at IS NULL)" : ""}`,
  binds: [ids, ...(target ? [target] : [])],
});

/**
 * Blank every card that cites one of these memories. Call it before a memory is forgotten or replaced, and after it is linked to a
 * private subject. With sharedOnly, a private subject's card is left alone, because a private card may hold text from a private
 * subject's members. A caller that already made the change says after. Costs one read when no card cites them. With strict a card that cannot be blanked throws, so the request fails.
 * @param {{DB: any}} env
 * @param {{ids: string[], now: () => number, ctx?: {waitUntil: (p: Promise<any>) => void}, sharedOnly?: boolean, after?: boolean, why?: string, room?: () => boolean, strict?: boolean}} f
 * @returns {Promise<string[]>} the ids of the cards that were blanked
 */
export async function clearCiting(env, { ids, now, ctx, sharedOnly = false, after = false, why = "member.gone", room, strict = false }) {
  const list = [...new Set(ids)].filter((id) => typeof id === "string" && id);
  if (!list.length) return [];
  const due = citing(JSON.stringify(list), { sharedOnly, after });
  return clearCards(env, due, await read(env.DB, due), { now, ctx, why, ids: list.slice(0, 5), room, strict });
}

/**
 * The step before a link from a memory to a subject is stored. One read tells whether the target is private and, in the same call,
 * which shared cards cite the memory. When it is private those cards are blanked now, before the link exists, so there is no moment
 * at which the memory belongs to a private subject and a shared card still holds its text. A card that cannot be blanked throws,
 * and the caller then does not store the link. Costs one call, the same as asking about the scope alone.
 * @param {{DB: any}} env
 * @param {{source: string, target: string, now: () => number, ctx?: {waitUntil: (p: Promise<any>) => void}}} f
 * @returns {Promise<boolean>} true when the target is a private subject
 */
export async function clearBeforeLink(env, { source, target, now, ctx }) {
  const due = citing(JSON.stringify([source]), { sharedOnly: true, target });
  const [scope, cards] = await env.DB.batch([env.DB.prepare("SELECT 1 AS n FROM subjects WHERE id = ? AND scope = 'private'").bind(target), env.DB.prepare(due.sql).bind(...due.binds)]);
  const isPrivate = scope.results.length > 0;
  if (isPrivate) await clearCards(env, due, cards.results, { now, ctx, why: "member.private", ids: [source], strict: true });
  return isPrivate;
}

// Why a cited memory (m) may not feed a card (s) any more.
const NOT_ALLOWED = `m.id IS NULL OR m.deleted_at IS NOT NULL OR m.valid_until IS NOT NULL OR (s.scope <> 'private' AND ${IN_PRIVATE("m.id")})`;
// A cited memory that is gone, trashed, closed or (for a shared card) private. extra widens the test.
const GONE = (extra) => `EXISTS (SELECT 1 FROM links l LEFT JOIN memories m ON m.id = l.target_id
  WHERE l.source_id = s.id AND l.link_type = 'derived_from'
    AND (${extra === "1" ? "" : `${extra} OR `}${NOT_ALLOWED}))`;

/**
 * Find the cards that cite a memory that may no longer feed them, and blank them. A cited memory may not feed a card when it is
 * trashed, replaced, gone, or (for a shared card) has an about link to a private subject. A memory that was only added to the
 * subject, or edited, does not count. Used by the nightly step as a backup.
 * @param {{DB: any}} env
 * With only, just that subject's card is looked at (a private subject that has become shared is the case).
 * With limit, at most that many cards (MAX_CLEARS when it is not given).
 * @param {{now: () => number, room?: () => boolean, only?: string, ctx?: {waitUntil: (p: Promise<any>) => void}, limit?: number, strict?: boolean}} f
 * @returns {Promise<string[]>} the ids of the cards that were blanked
 */
export async function clearIneligible(env, { now, room, only, ctx, limit = MAX_CLEARS, strict = false }) {
  const due = {
    sql: `SELECT s.id, s.slug, c.description, c.content, c.updated_at, ${QUESTION_VECTORS("s.id")} AS qvec FROM subjects s JOIN memories c ON c.id = s.id
       WHERE ${only ? "s.id = ? AND " : ""}(${GONE("1")} OR ${GONE("m.status = 'deprecated'")})`,
    binds: only ? [only] : [],
  };
  return clearCards(env, due, await read(env.DB, due, { limit }), { now, ctx, why: "member.gone", room, strict });
}
