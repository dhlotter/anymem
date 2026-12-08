// Assignment: which subjects a memory belongs to. It only decides, it never writes. after.js writes the links.
//
// Two signals, both cheap and both explainable:
//  1. alias    the slug, the name or an alias of an active or stale subject appears in the text as a whole word or phrase.
//  2. vote     at least 3 of the 5 nearest memories are members of one subject and the nearest of them is close enough.
// An alias match is certain (confidence 1.0) and beats a vote for the same subject. Nothing under 0.5 is linked.
//
// Budget: one read for the candidate subjects, one for the neighbours' memberships, one for the pairs already linked or
// rejected. At most 3 reads, and the 4th call of the whole step is the write batch in after.js.
import { SEES_PRIVATE_SQL } from "./private.js";
import { nameOf } from "./store.js";

export const MIN_ALIAS_CHARS = 3;
/** A slug, name or alias of exactly 2 characters matches only as a body signal that needs corroboration, never on its own and never in a name. */
export const SHORT_ALIAS_CHARS = 2;
/** A term in the memory's name is what the memory is about. A term only in the body may be a passing mention, so it scores lower. */
export const NAME_CONFIDENCE = 1;
export const TWO_TERM_CONFIDENCE = 0.75;
export const BODY_ONLY_CONFIDENCE = 0.6;
/** A body-only alias match needs at least this many neighbour votes, or a second term of the same subject, to link. */
export const MIN_CORROBORATION = 2;
export const VOTE_WINDOW = 5;
export const MIN_VOTES = 3;
export const MIN_VOTE_SIMILARITY = 0.6;
export const CONFIDENCE_FLOOR = 0.5;
/** A memory that belongs to more subjects than this is noise, so the best ones are kept. It also keeps the write step inside its budget. */
export const MAX_LINKS = 3;
const MAX_TEXT_CHARS = 4000;
const MAX_SUBJECTS = 2000;
const NOT_ASSIGNED_ORIGINS = ["profile", "person", "system"];
const WORD = /[\p{L}\p{N}_]/u;

const round2 = (n) => Math.round(n * 100) / 100;
const fold = (s) => s.toLowerCase().replace(/\s+/g, " ").trim();


/** True when term appears in text with no letter, digit or underscore next to it. Both are already folded. */
function hasWord(text, term) {
  for (let at = text.indexOf(term); at !== -1; at = text.indexOf(term, at + 1)) {
    const before = at > 0 ? text[at - 1] : "";
    const after = text[at + term.length] ?? "";
    if (!WORD.test(before) && !WORD.test(after)) return true;
  }
  return false;
}

/** The folded words a subject answers to: its slug (also with spaces for dashes), its name and its aliases. Full terms are 3 characters or more; short ones are exactly 2 and only ever count as weak body signals. */
function termsOf(row) {
  const raw = [row.slug, row.slug.replaceAll("-", " "), nameOf(row), ...JSON.parse(row.aliases)];
  const all = [...new Set(raw.map(fold))];
  return { full: all.filter((t) => t.length >= MIN_ALIAS_CHARS), short: all.filter((t) => t.length === SHORT_ALIAS_CHARS) };
}

/**
 * @typedef {object} Assignment
 * @property {{subject_id: string, slug: string, confidence: number, how: "alias" | "vote"}[]} links best first, at most MAX_LINKS
 * @property {string[]} ambiguous slugs of subjects that tied on an alias another subject has too, and so were not linked
 * @property {string[]} ambiguous_ids the card ids of the same subjects, in the same order
 * @property {string[]} private_ids the card ids among the links that belong to private subjects
 * @property {string | null} skipped why nothing was tried, or null
 */

/**
 * Decide the subjects of one memory. Reads only. dry is accepted so a caller can say it in the call, the result is the same.
 * A device that may not see private subjects (actor) is never given one, so a capture cannot find out that a private
 * subject exists by seeing its own memory disappear. The neighbours must already be cut to the ones the writer may see.
 * sharedOnly leaves private subjects out for any writer: the backfill does not know which device wrote an old memory.
 * votesBefore counts only the memberships made before that time, so a backfill walk is not steered by the links it made itself.
 * @param {{DB: any}} env
 * @param {{id: string, content: string, name?: string, neighbours?: {id: string, similarity: number}[], origin?: string | null, actor?: {kind: string, id: string}, now?: () => number, dry?: boolean, sharedOnly?: boolean, votesBefore?: number}} f
 * @returns {Promise<Assignment>}
 */
export async function assignMemory(env, { id, content, name = "", neighbours = [], origin = null, actor, sharedOnly = false, votesBefore }) {
  const out = { links: [], ambiguous: [], ambiguous_ids: [], private_ids: [], skipped: null };
  if (origin && NOT_ASSIGNED_ORIGINS.includes(origin)) return { ...out, skipped: "origin" };
  const text = fold(String(content ?? "").slice(0, MAX_TEXT_CHARS));
  const nameText = fold(String(name ?? ""));
  if (!text && !neighbours.length) return { ...out, skipped: "no_text" };

  // 1. The candidates. A device without allow_private never gets a private subject.
  const closed = actor?.kind === "device";
  const { results: rows } = await env.DB.prepare(
    `SELECT s.id, s.slug, s.kind, s.scope, s.aliases, m.description FROM subjects s JOIN memories m ON m.id = s.id
     WHERE s.status IN ('active', 'stale') AND m.deleted_at IS NULL${sharedOnly ? " AND s.scope = 'shared'" : closed ? ` AND (s.scope = 'shared' OR ${SEES_PRIVATE_SQL})` : ""}
     ORDER BY s.scope = 'private' DESC, s.id LIMIT ${MAX_SUBJECTS}`,
  ).bind(...(closed && !sharedOnly ? [actor.id] : [])).all();
  if (!rows.length) return { ...out, skipped: "no_subjects" };
  const subjects = new Map(rows.map((r) => [r.id, r]));
  if (subjects.has(id)) return { ...out, skipped: "card" };

  // 2. Alias match. A term that two subjects share ties them, and the tie is settled only by a term only one of them has.
  //    Where the term sits decides the confidence: in the memory's name it is what the memory is about (1.0), in the body it
  //    may be a passing mention (0.6 on its own, 0.75 with a second term of the same subject), and a 2-character term is only
  //    ever a body signal that needs corroboration.
  const holders = new Map();
  const matched = new Map(); // subject id to the terms of it that appear in the text
  if (text || nameText) {
    for (const r of rows) {
      const { full, short } = termsOf(r);
      for (const term of [...full, ...short]) {
        const inName = nameText ? hasWord(nameText, term) : false;
        const inBody = text ? hasWord(text, term) : false;
        if (!inName && !inBody) continue;
        if (!matched.has(r.id)) matched.set(r.id, { terms: new Set(), shorts: new Set(), nameHit: false });
        const m = matched.get(r.id);
        (full.includes(term) ? m.terms : m.shorts).add(term);
        if (inName && full.includes(term)) m.nameHit = true;
        if (!holders.has(term)) holders.set(term, new Set());
        holders.get(term).add(r.id);
      }
    }
  }
  const candidates = new Map(); // subject id to {confidence, how}
  const tied = new Set();
  for (const [sid, m] of matched) {
    const alone = [...m.terms, ...m.shorts].some((t) => holders.get(t).size === 1);
    if (!alone) { tied.add(sid); continue; }
    const confidence = m.nameHit ? NAME_CONFIDENCE : m.terms.size >= 2 ? TWO_TERM_CONFIDENCE : BODY_ONLY_CONFIDENCE;
    candidates.set(sid, { confidence, how: "alias" });
  }

  // 3. Neighbour vote, for subjects that are neither matched by alias nor tied.
  const votes = new Map(); // subject id to {n, best}
  const near = neighbours.filter((n) => n.id !== id).slice(0, VOTE_WINDOW);
  if (near.length >= MIN_CORROBORATION) {
    const before = Number.isFinite(votesBefore) ? " AND created_at < ?" : "";
    const { results: member } = await env.DB.prepare(`SELECT source_id, target_id FROM links WHERE link_type = 'about' AND source_id IN (SELECT value FROM json_each(?))${before}`)
      .bind(JSON.stringify(near.map((n) => n.id)), ...(before ? [votesBefore] : []))
      .all();
    for (const n of near) {
      for (const m of member) {
        if (m.source_id !== n.id || !subjects.has(m.target_id)) continue;
        const v = votes.get(m.target_id) ?? { n: 0, best: 0 };
        votes.set(m.target_id, { n: v.n + 1, best: Math.max(v.best, n.similarity) });
      }
    }
  }
  // A body-only mention, or a 2-character term, needs a second term of the same subject or at least two neighbour votes.
  // A private subject is the exception: privacy beats precision, so a bare mention links and hides the memory.
  for (const [sid, c] of candidates) {
    if (c.how !== "alias" || c.confidence >= TWO_TERM_CONFIDENCE) continue;
    if (subjects.get(sid).scope === "private") continue;
    if ((votes.get(sid)?.n ?? 0) < MIN_CORROBORATION && matched.get(sid).terms.size < 2) candidates.delete(sid);
  }
  for (const [sid, v] of votes) {
    if (candidates.has(sid) || tied.has(sid) || v.n < MIN_VOTES || v.best < MIN_VOTE_SIMILARITY) continue;
    const confidence = round2((v.n / VOTE_WINDOW) * v.best);
    if (confidence >= CONFIDENCE_FLOOR) candidates.set(sid, { confidence, how: "vote" });
  }
  if (!candidates.size && !tied.size) return out;

  // 4. Pairs that are already linked, and pairs a person said no to.
  const { results: known } = await env.DB.prepare(
    "SELECT l.target_id AS target_id, s.scope AS scope, s.status AS status, l.made_by AS made_by FROM links l LEFT JOIN subjects s ON s.id = l.target_id WHERE l.source_id = ? AND l.link_type = 'about' UNION ALL SELECT target_id, 'rejected', NULL, NULL FROM link_rejections WHERE source_id = ? AND link_type = 'about'",
  ).bind(id, id).all();
  const taken = new Set(known.map((k) => k.target_id));
  // A memory that belongs to a private subject, or is about to, stays private: a shared link would make every device able to read it,
  // because the private rule hides a memory only while it has no link to a shared subject. So it gets its private links and no others.
  const fresh = [...candidates].filter(([sid]) => !taken.has(sid));
  const keepsPrivate = known.some((k) => k.scope === "private") || fresh.some(([sid]) => subjects.get(sid).scope === "private");
  out.links = fresh
    .filter(([sid]) => !keepsPrivate || subjects.get(sid).scope === "private")
    .map(([sid, c]) => ({ subject_id: sid, slug: subjects.get(sid).slug, confidence: c.confidence, how: c.how }))
    .sort((a, b) => b.confidence - a.confidence || (a.slug < b.slug ? -1 : 1))
    // MAX_LINKS is how many subjects the system puts a memory in, so a second run never adds a fourth. Only links to a subject in use
    // count (a dismissed or waiting proposal does not), and when the memory turns private the system's shared links go, so then its
    // private links and the shared links a person made (which stay) count.
    .slice(0, Math.max(0, MAX_LINKS - known.filter((k) => (k.status === "active" || k.status === "stale") && (k.scope === "private" || (k.scope === "shared" && (!keepsPrivate || k.made_by !== "system")))).length));
  out.private_ids = out.links.filter((l) => subjects.get(l.subject_id).scope === "private").map((l) => l.subject_id);
  const left = [...tied].filter((sid) => !taken.has(sid)).sort((a, b) => (subjects.get(a).slug < subjects.get(b).slug ? -1 : 1));
  out.ambiguous = left.map((sid) => subjects.get(sid).slug);
  out.ambiguous_ids = left;
  return out;
}

/**
 * Drop the subject cards from a neighbour list, the way the write path does before it passes the list on. One read.
 * @param {{DB: any}} env
 * @template {{id: string}} T
 * @param {T[]} neighbours
 * @returns {Promise<T[]>}
 */
export async function withoutCards(env, neighbours) {
  if (!neighbours.length) return neighbours;
  const { results } = await env.DB.prepare("SELECT id FROM subjects WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(neighbours.map((n) => n.id))).all();
  const cards = new Set(results.map((r) => r.id));
  return cards.size ? neighbours.filter((n) => !cards.has(n.id)) : neighbours;
}
