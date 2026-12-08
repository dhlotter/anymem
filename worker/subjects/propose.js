// Proposed subjects. The system makes a proposal: a subject row with status `proposed` and a card memory with status `pending`,
// which recall and search never return. The person accepts it (it becomes active and the evidence is already linked) or dismisses
// it (it is retired and the slug stays taken, so the same proposal never comes back). With SUBJECTS_AUTO_ACCEPT on, a hint for a
// named thing (AUTO_ACCEPT_KINDS) that enough live memories name is accepted at once, with no click. Topics, areas and nightly
// cluster groups always wait for the click.
import { recordAudit } from "../audit.js";
import { parseMemory } from "../memory/parse.js";
import { createStore } from "../memory/store.js";
import { indexMemories } from "../search/indexer.js";
import { readsAsInstruction, screenExplicit } from "../write/screen.js";
import { autoAcceptOn, autoOn } from "./auto.js";
import { cleanHint, HINT_ORIGINS, isGeneric, mentions, plainName, slugOf } from "./hint.js";
import { DROP_PRIVATE_EVIDENCE_SQL } from "./private.js";
import { checkName, createSubjectStore, KINDS, PROPOSED_BRIEF } from "./store.js";

export { PROPOSED_BRIEF, slugOf };

/** Proposals waiting for a click at one time. More than this and a proposal is refused, so a flood of captures cannot bury the person. The insert itself checks it. */
export const MAX_PROPOSED = 25;
const MAX_EVIDENCE = 50;

// A hint names a subject from one memory. One mention is not a subject (a tool the person used once would be one), so the first
// mention is only remembered and the second memory that names it makes the proposal. The memory is one small JSON value in the
// meta table, {slug: {name, kind, ids, day}}, kept 14 days and at most 200 names. It is read and written without a lock, so two
// hints at once can lose one entry. That costs one more mention, never a wrong proposal.
const CANDIDATES_KEY = "hint_candidates";
const CANDIDATE_DAYS = 14;
const CANDIDATE_MAX = 200;
const DEFAULT_MENTIONS = 2;
const MAX_MENTIONS = 5;

/** How many separate memories must name a subject before it is proposed. SUBJECTS_HINT_MENTIONS, 1 to 5, default 2. 1 proposes on the first mention. */
export function hintMentions(env) {
  const n = Number(env.SUBJECTS_HINT_MENTIONS);
  return Number.isInteger(n) && n >= 1 && n <= MAX_MENTIONS ? n : DEFAULT_MENTIONS;
}
const DAY_MS = 24 * 60 * 60 * 1000;

/** What the audit row says for each step that proposes, and for the system accepting a named thing by itself. */
const STEPS = { propose: { route: "propose.subject", how: "hint" }, cluster: { route: "cluster.propose", how: "cluster" }, accept: { route: "accept.subject", how: "auto" } };

/** The tag on the card of a proposal made from a hint. Nightly clustering makes project proposals too, and only a hint's may be accepted later with no click. */
const HINT_TAG = "subject-source:hint";

/** The kinds a hint may turn into an active subject with no click, when SUBJECTS_AUTO_ACCEPT is on. Each names one thing, so a wrong one is rare and easy to retire. */
export const AUTO_ACCEPT_KINDS = ["person", "pet", "asset", "product", "project"];

// The same card text as createSubjectStore, written here so this module does not reach into the store's private helpers. A test keeps the two equal.
const cardContent = ({ slug, kind, name, brief }) => `---\nname: ${slug}\ndescription: ${kind} card for ${name}\nmetadata:\n  type: project\n---\n\n${brief}`;

const round2 = (n) => Math.round(n * 100) / 100;
const asClock = (now) => (typeof now === "function" ? now : () => (Number.isFinite(now) ? now : Date.now()));

/** The evidence that can be used: a memory id and a confidence from 0 to 1, each memory once. */
function cleanEvidence(evidence) {
  const seen = new Set();
  const out = [];
  for (const e of Array.isArray(evidence) ? evidence : []) {
    if (!e || typeof e.id !== "string" || !e.id || seen.has(e.id)) continue;
    seen.add(e.id);
    out.push({ id: e.id, confidence: round2(Math.min(1, Math.max(0, Number.isFinite(e.confidence) ? e.confidence : 1))) });
    if (out.length >= MAX_EVIDENCE) break;
  }
  return out;
}

const decimal = (n) => (Number.isInteger(n) ? n.toFixed(1) : String(n));

async function audit(db, { step, conf, now, status, ids }) {
  // The script column keeps letters, digits and ._:- only, so the decision is written as how:hint.conf:1.0
  const script = `how:${STEPS[step].how}.conf:${decimal(conf)}`;
  await recordAudit(db, { ts: now(), actor: { kind: "system", id: step }, harness: "system", script, method: "SYSTEM", route: STEPS[step].route, status, durationMs: 0, memoryIds: ids }).catch(() => console.error("audit write failed"));
}

/** Take back a proposal that still waits: no subject row, the card in the trash, so the slug is free again. Never throws. */
async function dropProposal(db, id, clock, memories = createStore(db, clock)) {
  // The card goes only when the waiting row did. A proposal another request accepted or dismissed a moment ago keeps its card.
  const gone = await db.prepare("DELETE FROM subjects WHERE id = ? AND status = 'proposed'").bind(id).run().catch(() => null);
  if (gone?.meta?.changes) await memories.softDelete(id).catch(() => {});
}

/**
 * Make a proposed subject with its evidence. Returns {ok: true, slug, id}, or {ok: false, reason} where reason is bad_name, bad_kind,
 * generic, secret, instruction, no_evidence, exists or failed. Nothing is made for a refusal. The unique slug is the guard against two
 * callers at once: the loser's card goes to the trash and it gets "exists".
 * step says who is proposing, "propose" for a hint or "cluster" for the nightly clustering, and picks the audit route.
 * Never throws.
 * @param {{DB: any}} env
 * capped false lets the proposal past MAX_PROPOSED, for a hint that is accepted at once and so never waits.
 * @param {{name: string, kind: string, evidence: {id: string, confidence: number}[], now: (() => number) | number, madeBy?: string, step?: "propose" | "cluster", capped?: boolean}} f
 * @returns {Promise<{ok: true, slug: string, id: string, linked: number} | {ok: false, reason: string}>}
 */
export async function createProposed(env, { name, kind, evidence, now, madeBy = "system", step = "propose", capped = true }) {
  const clock = asClock(now);
  const db = env.DB;
  let text;
  try {
    text = checkName(name);
  } catch {
    return { ok: false, reason: "bad_name" };
  }
  // The same plain text rule as a hint, so a name from any caller cannot carry a link, an address, a sentence or hidden characters.
  text = plainName(text);
  if (!text) return { ok: false, reason: "bad_name" };
  if (!KINDS.includes(kind)) return { ok: false, reason: "bad_kind" };
  const slug = slugOf(text);
  if (!slug) return { ok: false, reason: "bad_name" };
  if (isGeneric(text) || isGeneric(slug.replace(/-/g, " "))) return { ok: false, reason: "generic" };
  if (!screenExplicit(text).ok) return { ok: false, reason: "secret" };
  if (readsAsInstruction(text)) return { ok: false, reason: "instruction" };
  const proof = cleanEvidence(evidence);
  if (!proof.length) return { ok: false, reason: "no_evidence" };

  const folded = text.toLowerCase().split(/\s+/).join(" ");
  const who = step === "cluster" ? "cluster" : "propose";
  let cardId = null;
  let rowMade = false;
  let evidenced = false;
  const memories = createStore(db, clock);
  /** Undo a proposal that did not get its evidence: no subject row, the card in the trash, so the slug is free for a retry. Never throws. */
  const undo = async () => {
    if (rowMade) await dropProposal(db, cardId, clock, memories);
    else if (cardId) await memories.softDelete(cardId).catch(() => {});
  };
  try {
    // A slug in any status is taken, and so is a name an existing subject already answers to.
    const taken = await db.prepare("SELECT 1 AS n FROM subjects s WHERE s.slug = ? OR EXISTS (SELECT 1 FROM json_each(s.aliases) j WHERE j.value IN (?, ?)) LIMIT 1").bind(slug, folded, slug).first();
    if (taken) return { ok: false, reason: "exists" };

    const at = clock();
    const parsed = await parseMemory(cardContent({ slug, kind, name: text, brief: PROPOSED_BRIEF }), ["subject", `subject:${slug}`, `subject-kind:${kind}`, ...(who === "propose" ? [HINT_TAG] : [])]);
    const card = await memories.create({ ...parsed, origin: "system", status: "pending", harness: "" });
    cardId = card.id;
    try {
      // The cap is part of the insert, so many proposals at once cannot all pass a check that each made before any of them wrote.
      const made = await db
        .prepare("INSERT INTO subjects (id, slug, kind, status, scope, fields, aliases, created_at, updated_at) SELECT ?, ?, ?, 'proposed', 'shared', '{}', '[]', ?, ? WHERE (SELECT COUNT(*) FROM subjects WHERE status = 'proposed') < ?")
        .bind(card.id, slug, kind, at, at, capped ? MAX_PROPOSED : Number.MAX_SAFE_INTEGER)
        .run();
      if (made.meta.changes === 0) {
        await undo();
        return { ok: false, reason: "too_many" };
      }
      rowMade = true;
    } catch (err) {
      // Two proposals for one slug: the loser's card goes to the trash, and the nightly purge removes it.
      await undo();
      cardId = null;
      if (/UNIQUE constraint failed: subjects/.test(String(err?.message))) return { ok: false, reason: "exists" };
      throw err;
    }
    // One batch for every link, each only when the memory is live, is not itself a card and does not belong to a private subject,
    // because a link to a proposal (always shared) must never change who may see a memory that a person kept private.
    const linked = await db.batch(
      proof.map((e) =>
        db
          .prepare(
            "INSERT OR IGNORE INTO links (source_id, target_id, link_type, created_at, made_by, confidence) SELECT ?, ?, 'about', ?, ?, ? WHERE EXISTS (SELECT 1 FROM memories WHERE id = ? AND deleted_at IS NULL AND valid_until IS NULL AND status <> 'pending') AND NOT EXISTS (SELECT 1 FROM subjects WHERE id = ?) AND NOT EXISTS (SELECT 1 FROM links l JOIN subjects s ON s.id = l.target_id WHERE l.source_id = ? AND l.link_type = 'about' AND s.scope = 'private')",
          )
          .bind(e.id, card.id, at, madeBy, e.confidence, e.id, e.id, e.id),
      ),
    );
    const count = linked.filter((r) => r.meta.changes > 0).length;
    if (!count) {
      // A proposal with no evidence is a card nobody can judge, and its slug would stay taken, so it is not kept.
      await undo();
      return { ok: false, reason: "no_evidence" };
    }
    evidenced = true;
    const conf = round2(proof.reduce((sum, e) => sum + e.confidence, 0) / proof.length);
    await audit(db, { step: who, conf, now: clock, status: 200, ids: [card.id, ...proof.map((e) => e.id)] });
    return { ok: true, slug, id: card.id, linked: count };
  } catch {
    console.error("proposing a subject failed");
    // Anything that went wrong before the evidence was written leaves no card and no row behind, so a retry is not told "exists" for ever.
    if (!evidenced) await undo();
    await audit(db, { step: who, conf: 0, now: clock, status: 500, ids: [cardId, ...proof.map((e) => e.id)].filter(Boolean) });
    return { ok: false, reason: "failed" };
  }
}

/**
 * Make a proposed subject active: the evidence links of a memory that has a private link since go first, the guarded UPDATE decides, the
 * card turns active and the one line proposal brief goes. The person's Accept click and the automatic accept both run this. Returns the
 * subject, or null when it was not waiting (a double click, or another caller won). Throws when the card cannot be made active, after
 * putting the subject back to proposed.
 * @param {{DB: any}} env
 * @param {string} id the card id
 * @param {() => number} now
 * @param {(p: Promise<any>) => void} [later] runs the reindex of the card in the background, the request's waitUntil. Without it the reindex is awaited.
 */
export async function acceptProposed(env, id, now, later) {
  const subjects = createSubjectStore(env.DB, now);
  const before = await subjects.get(id);
  if (!before) return null;
  // The statement only touches a card that is still proposed, while no closed device can see it.
  await env.DB.prepare(`${DROP_PRIVATE_EVIDENCE_SQL} AND EXISTS (SELECT 1 FROM subjects WHERE id = ? AND status = 'proposed')`).bind(id, id).run();
  const claim = await env.DB.prepare("UPDATE subjects SET status = 'active', updated_at = ? WHERE id = ? AND status = 'proposed'").bind(now(), id).run();
  if (claim.meta.changes === 0) return null;
  let cleared = false;
  try {
    await createStore(env.DB, now).setStatus(id, "active");
    // The one line the system wrote is not a brief, so it goes. A brief the person already edited stays.
    if (before.brief.trim() === PROPOSED_BRIEF) {
      await subjects.update(id, { brief: "" });
      cleared = true;
      const job = indexMemories(env, [id], now).catch(() => console.error("indexing failed"));
      if (later) later(job);
      else await job;
    }
  } catch (err) {
    await env.DB.prepare("UPDATE subjects SET status = 'proposed' WHERE id = ? AND status = 'active'").bind(id).run().catch(() => {});
    await createStore(env.DB, now).setStatus(id, "pending").catch(() => {});
    // Put the placeholder back, so a later click still sees the system's line and reindexes the card.
    if (cleared) await subjects.update(id, { brief: PROPOSED_BRIEF }).catch(() => {});
    throw err;
  }
  return subjects.get(id);
}

const wordsOf = (slug) => new Set(String(slug).split("-").filter(Boolean));
const isSubset = (small, big) => small.size > 0 && [...small].every((w) => big.has(w));

/**
 * The subject in one of the given statuses that a name is the same thing as, by whole dash separated words of the slug (lg-tv and
 * lg-webos-tv), or null.
 * @param {string[]} statuses
 */
async function matchingSubject(db, slug, statuses) {
  const mine = wordsOf(slug);
  const { results } = await db.prepare(`SELECT id, slug, kind FROM subjects WHERE status IN (${statuses.map(() => "?").join(", ")})`).bind(...statuses).all();
  return (results ?? []).find((r) => { const theirs = wordsOf(r.slug); return isSubset(mine, theirs) || isSubset(theirs, mine); }) ?? null;
}

/** Accept a proposal with no click and write the audit row, failed or not. Returns whether it is active now. Never throws. */
async function autoAccept(env, id, ids, clock) {
  try {
    if (await acceptProposed(env, id, clock)) {
      await audit(env.DB, { step: "accept", conf: 1, now: clock, status: 200, ids: [id, ...ids] });
      return true;
    }
    return false;
  } catch {
    console.error("accepting a subject failed");
    await audit(env.DB, { step: "accept", conf: 0, now: clock, status: 500, ids: [id, ...ids] });
    return false;
  }
}

/** How many live memories are evidence for a subject. */
async function liveEvidence(db, id) {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM links l JOIN memories m ON m.id = l.source_id WHERE l.target_id = ? AND l.link_type = 'about' AND m.deleted_at IS NULL AND m.valid_until IS NULL AND m.status <> 'pending'").bind(id).first();
  return row?.n ?? 0;
}

/** Whether a waiting proposal was made from a hint. */
async function fromHint(db, id) {
  return Boolean(await db.prepare("SELECT 1 AS n FROM memory_tags WHERE memory_id = ? AND tag = ?").bind(id, HINT_TAG).first());
}

/** How many proposals wait for a click. A failed read counts as full, so a doubtful proposal is taken back. */
async function waitingCount(db) {
  return (await db.prepare("SELECT COUNT(*) AS n FROM subjects WHERE status = 'proposed'").first().catch(() => null))?.n ?? Number.MAX_SAFE_INTEGER;
}

/** Link one more memory to a proposal that waits for a click, under the same guards as the evidence of a new proposal, and never a link a person removed. Returns whether a link was made. */
async function addEvidence(db, cardId, memoryId, now) {
  const res = await db
    .prepare(
      "INSERT OR IGNORE INTO links (source_id, target_id, link_type, created_at, made_by, confidence) SELECT ?, ?, 'about', ?, 'system', 1 WHERE EXISTS (SELECT 1 FROM memories WHERE id = ? AND deleted_at IS NULL AND valid_until IS NULL AND status <> 'pending') AND NOT EXISTS (SELECT 1 FROM subjects WHERE id = ?) AND NOT EXISTS (SELECT 1 FROM links l JOIN subjects s ON s.id = l.target_id WHERE l.source_id = ? AND l.link_type = 'about' AND s.scope = 'private') AND EXISTS (SELECT 1 FROM subjects WHERE id = ? AND status = 'proposed') AND NOT EXISTS (SELECT 1 FROM link_rejections WHERE source_id = ? AND target_id = ? AND link_type = 'about')",
    )
    .bind(memoryId, cardId, now, memoryId, memoryId, memoryId, cardId, memoryId, cardId)
    .run();
  return res.meta.changes > 0;
}

async function readCandidates(db, today) {
  const row = await db.prepare("SELECT value FROM meta WHERE key = ?").bind(CANDIDATES_KEY).first();
  let value = {};
  try {
    const parsed = JSON.parse(row?.value ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) value = parsed;
  } catch {
    // an unreadable value is no memory of earlier mentions
  }
  return Object.fromEntries(Object.entries(value).filter(([, c]) => c && Array.isArray(c.ids) && today - (c.day ?? 0) <= CANDIDATE_DAYS));
}

async function writeCandidates(db, candidates) {
  const keep = Object.entries(candidates).sort((a, b) => (b[1].day ?? 0) - (a[1].day ?? 0)).slice(0, CANDIDATE_MAX);
  await db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(CANDIDATES_KEY, JSON.stringify(Object.fromEntries(keep))).run();
}

/**
 * Propose a subject from the extractor's hint about one memory. The hint must be well formed, the memory must be a live capture or
 * explicit write, and the name must stand in the memory's own text, so a hint cannot invent a subject the memory is not about.
 * Does nothing unless both subject flags are on. Never throws.
 * @param {{DB: any}} env
 * @param {{memoryId: string, hint: {name: string, kind: string}, now: (() => number) | number}} f
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
export async function proposeFromHint(env, { memoryId, hint, now }) {
  if (!autoOn(env)) return { ok: false, reason: "off" };
  const clean = cleanHint(hint);
  if (!clean) return { ok: false, reason: "bad_hint" };
  let waiting = 0;
  try {
    // Only the description and the body count, as in the write path: the front matter holds a label and a type, not what the memory says.
    // A memory that already belongs to a subject is left alone. It may belong to a private one, and a link to a new shared card would un-hide it.
    const memory = await env.DB.prepare(
      "SELECT description, body, origin, (SELECT COUNT(*) FROM subjects WHERE status = 'proposed') AS waiting, EXISTS (SELECT 1 FROM links l JOIN subjects s ON s.id = l.target_id WHERE l.source_id = memories.id AND l.link_type = 'about' AND s.status <> 'retired') AS linked FROM memories WHERE id = ? AND deleted_at IS NULL AND valid_until IS NULL AND status <> 'pending'",
    )
      .bind(memoryId)
      .first();
    if (!memory || !HINT_ORIGINS.includes(memory.origin)) return { ok: false, reason: "bad_memory" };
    if (memory.linked) return { ok: false, reason: "already_linked" };
    if (!mentions([memory.description, memory.body].filter(Boolean).join("\n"), clean.name)) return { ok: false, reason: "not_in_memory" };
    // A full queue still takes more evidence for a proposal that waits, and a named thing that will be accepted at once never waits.
    waiting = memory.waiting;
  } catch {
    return { ok: false, reason: "failed" };
  }
  const clock = asClock(now);
  try {
    const slug = slugOf(clean.name);
    if (!slug) return { ok: false, reason: "bad_name" };
    // A named thing may become a subject with no click, unless a subject in use already answers to a variant of the name: then a
    // person decides whether it is the same thing, so auto-accept never makes a duplicate.
    let auto = autoAcceptOn(env) && AUTO_ACCEPT_KINDS.includes(clean.kind);
    if (auto && (await matchingSubject(env.DB, slug, ["active", "stale"]))) auto = false;
    // The same thing as a proposal that already waits: this memory is more evidence for it, not a second proposal. A named thing that
    // waits from before the switch was on (or from a failed accept) is accepted now, once enough live memories name it, unless a subject
    // in use answers to a variant of the waiting card's own name. A waiting project that nightly clustering made always waits for a
    // click, because those are a person's call. One a hint made carries the hint tag and may be accepted.
    const same = await matchingSubject(env.DB, slug, ["proposed"]);
    if (same) {
      if (!(await addEvidence(env.DB, same.id, memoryId, clock()))) return { ok: false, reason: "no_evidence" };
      await audit(env.DB, { step: "propose", conf: 1, now: clock, status: 200, ids: [same.id, memoryId] });
      if (auto && AUTO_ACCEPT_KINDS.includes(same.kind) && (same.kind !== "project" || (await fromHint(env.DB, same.id))) && !(await matchingSubject(env.DB, same.slug, ["active", "stale"])) && (await liveEvidence(env.DB, same.id)) >= hintMentions(env) && (await autoAccept(env, same.id, [memoryId], clock))) {
        return { ok: true, merged: same.slug, accepted: same.slug };
      }
      return { ok: true, merged: same.slug };
    }
    if (!auto && waiting >= MAX_PROPOSED) return { ok: false, reason: "too_many" };
    // Memories that name a subject are remembered until enough of them have, then the proposal is made with all of them as evidence.
    const today = Math.floor(clock() / DAY_MS);
    const candidates = await readCandidates(env.DB, today);
    const earlier = candidates[slug]?.ids?.filter((id) => id !== memoryId) ?? [];
    if (earlier.length + 1 < hintMentions(env)) {
      candidates[slug] = { name: clean.name, kind: clean.kind, ids: [...earlier, memoryId].slice(-MAX_MENTIONS), day: today };
      await writeCandidates(env.DB, candidates);
      return { ok: false, reason: "waiting" };
    }
    const evidence = [...earlier, memoryId];
    const made = await createProposed(env, { name: clean.name, kind: clean.kind, evidence: evidence.map((id) => ({ id, confidence: 1 })), now, capped: !auto });
    if (!made.ok) return { ok: false, reason: made.reason };
    delete candidates[slug];
    await writeCandidates(env.DB, candidates).catch(() => {});
    // A named thing that enough live memories name is a subject now, when the person turned that on. Only links that were made count,
    // so a remembered mention that was forgotten since does not. A failed accept leaves the proposal waiting for a click.
    if (auto && made.linked >= hintMentions(env) && (await autoAccept(env, made.id, evidence, clock))) return { ok: true, accepted: made.slug };
    // It only got past a full queue because it was to be accepted at once. It was not, so it goes, and the queue stays at the cap.
    // The queue is counted again: other proposals may have filled it since the first read.
    if (auto && (await waitingCount(env.DB)) > MAX_PROPOSED) {
      await dropProposal(env.DB, made.id, clock);
      return { ok: false, reason: "too_many" };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "failed" };
  }
}
