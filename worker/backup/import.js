// Import of export format v2 (a backup or GET /export). Idempotent by id: a memory that exists is skipped whole, with its
// versions and questions, so sending a page twice changes nothing. Rows are stored as they are, so ids, times, validity,
// the trash time and the content come back exactly. Search keys are not imported. After the last page call /admin/reindex.
// The links, the link rejections and the devices go in with the page that reaches the end of the entries list. What hides a memory from a
// closed device does not wait for that page: the cards of private subjects go in before any other memory, each with its subject row, and
// a memory goes in with its links to private subjects, in one batch. So a restore that is halfway, or that stopped, shows no private memory.
import { badRequest, conflict, HttpError } from "../http.js";
import { FTS_INSERT } from "../memory/store.js";
import { memoryIdFits } from "../search/chunk.js";
import { clearIneligible } from "../subjects/clear.js";
import { SHED_ALL_SQL } from "../subjects/private.js";
import { KINDS as SUBJECT_KINDS, STATUSES as SUBJECT_STATUSES } from "../subjects/store.js";
import { MEMORY_COLUMNS } from "./export.js";

const PARALLEL = 10;
const MAX_ERRORS = 20;
const LINK_BATCH = 100;
const MAX_HASH_CHARS = 128;
const MAX_REASON_CHARS = 64;
const HASH = /^[0-9a-f]{64}$/;
const REQUIRED_TEXT = ["id", "content", "content_hash"];
const OPTIONAL_TEXT = ["name", "description", "body", "harness", "session", "project"];
const REQUIRED_TIME = ["valid_from", "created_at", "updated_at"];
const OPTIONAL_TIME = ["probation_until", "valid_until", "last_recalled_at", "deleted_at"];

const isTime = (v) => Number.isSafeInteger(v) && v >= 0;

/** The column values of one entry, in MEMORY_COLUMNS order. Throws a 400 that names the problem. */
export function memoryValues(e) {
  if (!e || typeof e !== "object") throw badRequest("An entry must be an object.");
  for (const f of REQUIRED_TEXT) if (typeof e[f] !== "string" || !e[f]) throw badRequest(`An entry needs ${f} as text.`);
  if (!memoryIdFits(e.id)) throw badRequest("An entry id is at most 50 bytes, so its search ids fit the 64 byte limit of Vectorize.");
  for (const f of OPTIONAL_TEXT) if (e[f] !== undefined && typeof e[f] !== "string") throw badRequest(`${f} must be text.`);
  for (const f of REQUIRED_TIME) if (!isTime(e[f])) throw badRequest(`${f} must be a whole number of milliseconds.`);
  for (const f of OPTIONAL_TIME) if (e[f] !== undefined && e[f] !== null && !isTime(e[f])) throw badRequest(`${f} must be a whole number of milliseconds or null.`);
  if (e.recall_count !== undefined && !isTime(e.recall_count)) throw badRequest("recall_count must be a whole number.");
  if (e.superseded_by !== undefined && e.superseded_by !== null && typeof e.superseded_by !== "string") throw badRequest("superseded_by must be text or null.");
  if (!Array.isArray(e.tags) || e.tags.some((t) => typeof t !== "string" || !t)) throw badRequest("tags must be a list of text.");
  const pinned = e.pinned === true || e.pinned === 1 ? 1 : e.pinned === false || e.pinned === 0 || e.pinned === undefined ? 0 : null;
  if (pinned === null) throw badRequest("pinned must be 0 or 1.");
  return MEMORY_COLUMNS.map((c) => {
    if (c === "pinned") return pinned;
    if (c === "recall_count") return e.recall_count ?? 0;
    if (c === "status") return e.status ?? "active";
    if (OPTIONAL_TEXT.includes(c)) return e[c] ?? "";
    return e[c] ?? null;
  });
}

function checkChild(rows, name, fields) {
  for (const r of rows) {
    if (!r || typeof r !== "object" || typeof r.memory_id !== "string") throw badRequest(`${name} rows need a memory_id.`);
    for (const [f, kind] of Object.entries(fields)) if (typeof r[f] !== kind) throw badRequest(`${name} rows need ${f} as ${kind === "number" ? "a number" : "text"}.`);
  }
}

const groupBy = (rows, key = "memory_id") => {
  const map = new Map();
  for (const r of rows) (map.get(r[key]) ?? map.set(r[key], []).get(r[key])).push(r);
  return map;
};

/** The rows a list of batch results changed. */
const changes = (results) => results.reduce((n, r) => n + r.meta.changes, 0);

/** The statements that store one memory with its tags, versions and questions, and with hides, the rows that hide it. One batch, so it is all or nothing. */
function statementsFor(db, entry, values, versions, questions, hides = []) {
  const marks = MEMORY_COLUMNS.map(() => "?").join(", ");
  const out = [db.prepare(`INSERT INTO memories (${MEMORY_COLUMNS.join(", ")}) VALUES (${marks})`).bind(...values)];
  if (entry.tags.length) out.push(db.prepare("INSERT INTO memory_tags (memory_id, tag) SELECT ?, value FROM json_each(?)").bind(entry.id, JSON.stringify([...new Set(entry.tags)])));
  if (versions.length) {
    out.push(
      db
        .prepare("INSERT INTO memory_versions (memory_id, seq, snapshot, reason, created_at) SELECT ?, json_extract(value, '$.seq'), json_extract(value, '$.snapshot'), json_extract(value, '$.reason'), json_extract(value, '$.created_at') FROM json_each(?)")
        .bind(entry.id, JSON.stringify(versions)),
    );
  }
  if (questions.length) {
    out.push(
      db
        .prepare("INSERT INTO memory_keys (memory_id, key_type, position, text, vector_id, created_at) SELECT ?, 'question', json_extract(value, '$.position'), json_extract(value, '$.text'), NULL, json_extract(value, '$.created_at') FROM json_each(?)")
        .bind(entry.id, JSON.stringify(questions)),
    );
  }
  out.push(db.prepare(FTS_INSERT).bind(entry.id), ...hides);
  return out;
}

/** Throws a 400 for a link or a link rejection that is malformed. Run over the whole lists before the first write. */
function checkLinks(links, rejections) {
  for (const l of links) {
    if (![l?.source_id, l?.target_id, l?.link_type].every((v) => typeof v === "string" && v) || !isTime(l.created_at)) throw badRequest("A link needs source_id, target_id, link_type and created_at.");
    if (l.made_by !== undefined && l.made_by !== "user" && l.made_by !== "system") throw badRequest("made_by must be user or system.");
    if (l.confidence !== undefined && l.confidence !== null && typeof l.confidence !== "number") throw badRequest("confidence must be a number or null.");
  }
  for (const l of rejections) {
    if (![l?.source_id, l?.target_id, l?.link_type].every((v) => typeof v === "string" && v) || !isTime(l.created_at)) throw badRequest("A link rejection needs source_id, target_id, link_type and created_at.");
  }
}

/** A backup from before link provenance has no made_by or confidence, so the defaults apply: a user link, no confidence. */
const linkStatement = (db, l) =>
  db
    .prepare("INSERT OR IGNORE INTO links (source_id, target_id, link_type, created_at, made_by, confidence) SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM memories WHERE id = ?) AND EXISTS (SELECT 1 FROM memories WHERE id = ?)")
    .bind(l.source_id, l.target_id, l.link_type, l.created_at, l.made_by ?? "user", l.confidence ?? null, l.source_id, l.target_id);

/**
 * Run statements that add links or subjects, a batch at a time, and return the number of rows added. A link the system made to a shared
 * subject makes a private member readable, so it is taken away again in the batch that could bring it or its subject in, never later.
 */
async function addThenShed(db, statements) {
  let added = 0;
  for (let i = 0; i < statements.length; i += LINK_BATCH) {
    const part = statements.slice(i, i + LINK_BATCH);
    const done = await db.batch([...part, db.prepare(SHED_ALL_SQL)]);
    added += changes(done.slice(0, part.length));
  }
  return added;
}

/** The links the user turned down, which an older backup does not have. */
async function importLinkRejections(db, rejections) {
  let added = 0;
  for (let i = 0; i < rejections.length; i += LINK_BATCH) {
    const statements = rejections.slice(i, i + LINK_BATCH).map((l) =>
      db
        .prepare("INSERT OR IGNORE INTO link_rejections (source_id, target_id, link_type, created_at) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM memories WHERE id = ?) AND EXISTS (SELECT 1 FROM memories WHERE id = ?)")
        .bind(l.source_id, l.target_id, l.link_type, l.created_at, l.source_id, l.target_id),
    );
    added += changes(await db.batch(statements));
  }
  return added;
}

/** The text of a subjects.fields or subjects.aliases column when it holds JSON of the wanted shape, else null. A missing one takes the column default. */
function jsonColumn(value, fallback, isArray) {
  if (value === undefined) return fallback;
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) === isArray && (!isArray || parsed.every((t) => typeof t === "string")) && parsed !== null && typeof parsed === "object" ? value : null;
  } catch {
    return null;
  }
}

/** The statement that adds one subject when its card memory is in the store, or null when the row is malformed. With strict, a row that is in the way is an error and not a skip. */
function subjectStatement(db, s, strict = false) {
  const id = typeof s?.id === "string" ? s.id : null;
  const scope = s?.scope ?? "shared";
  const fields = jsonColumn(s?.fields, "{}", false);
  const aliases = jsonColumn(s?.aliases, "[]", true);
  // The brief columns arrived in 0007. A backup from before has none, which means a brief that was never built.
  const memberHash = s?.member_hash ?? "";
  const staleReason = s?.stale_reason ?? "";
  const builtAt = s?.built_at ?? null;
  const briefOk = typeof memberHash === "string" && memberHash.length <= MAX_HASH_CHARS && typeof staleReason === "string" && staleReason.length <= MAX_REASON_CHARS && (builtAt === null || isTime(builtAt));
  if (!id || typeof s.slug !== "string" || !s.slug || !SUBJECT_KINDS.includes(s.kind) || !SUBJECT_STATUSES.includes(s.status) || !["shared", "private"].includes(scope) || fields === null || aliases === null || !briefOk || !isTime(s.created_at) || !isTime(s.updated_at)) return null;
  return db
    .prepare(`INSERT ${strict ? "" : "OR IGNORE "}INTO subjects (id, slug, kind, status, scope, fields, aliases, created_at, updated_at, member_hash, built_at, stale_reason) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM memories WHERE id = ?)`)
    .bind(id, s.slug, s.kind, s.status, scope, fields, aliases, s.created_at, s.updated_at, memberHash, builtAt, staleReason, id);
}

/**
 * The subjects. A row goes in only when its card memory is in the store by now, so a card that was not imported takes its
 * subject with it. A slug that is taken already is skipped. A backup from before subjects has none.
 * Returns the number of rows added.
 */
async function importSubjects(db, subjects, errors) {
  const statements = [];
  for (const s of subjects) {
    const statement = subjectStatement(db, s);
    if (statement) statements.push(statement);
    else errors.push({ id: typeof s?.id === "string" ? s.id.slice(0, 64) : null, error: "A subject needs id, slug, a kind and status it knows, scope shared or private, fields as a JSON object, aliases as a JSON list, created_at and updated_at, and member_hash, built_at and stale_reason when it has them." });
  }
  return addThenShed(db, statements);
}

/** True for a subject whose row hides its card from a closed device: a private one, a proposal, or a scope this Worker cannot read. */
const hides = (s, card) => (s?.scope ?? "shared") !== "shared" || s?.status === "proposed" || card?.status === "pending";

/**
 * The hidden subjects of the document that the store does not have yet, each with the entry of its card (null when the card is in the store).
 * One that cannot be stored would leave its card (and the members of a private one) readable by every device, so any problem refuses the
 * whole import with 409 private_subject, before anything is written.
 * @returns {Promise<{subject: any, entry: any}[]>}
 */
async function planPrivate(db, subjects, entries) {
  const entryOf = new Map(entries.map((e) => [e?.id, e]));
  const rows = subjects.filter((s) => hides(s, entryOf.get(s?.id)));
  if (!rows.length) return [];
  const [have, slugs, cards] = await db.batch([
    db.prepare("SELECT id FROM subjects WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(rows.map((s) => s.id ?? ""))),
    db.prepare("SELECT slug FROM subjects WHERE slug IN (SELECT value FROM json_each(?))").bind(JSON.stringify(rows.map((s) => s.slug ?? ""))),
    db.prepare("SELECT id FROM memories WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(rows.map((s) => s.id ?? ""))),
  ]);
  const stored = new Set(have.results.map((r) => r.id));
  const taken = new Set(slugs.results.map((r) => r.slug));
  const present = new Set(cards.results.map((r) => r.id));
  const refuse = (s, why) => conflict(`The private or proposed subject ${String(s.slug ?? s.id).slice(0, 64)} cannot be restored: ${why}. Nothing was written, because its text would be readable by every device. Correct the document, or take the subject and its memories out of it, and retry.`, "private_subject");
  const plan = [];
  for (const s of rows) {
    if (stored.has(s.id)) continue; // the store's own row is newer and stays, private or not
    if (!subjectStatement(db, s)) throw refuse(s, "its row is malformed");
    if (taken.has(s.slug)) throw refuse(s, "its slug is taken by another subject");
    taken.add(s.slug);
    const entry = present.has(s.id) ? null : entryOf.get(s.id);
    if (entry === undefined) throw refuse(s, "its card memory is not in the document or the store");
    try {
      if (entry) memoryValues(entry);
    } catch (err) {
      throw refuse(s, `its card is not valid (${err.message})`);
    }
    plan.push({ subject: s, entry });
  }
  return plan;
}

/**
 * A device comes back revoked unless the admin named it in reactivate. A backup taken before a revocation still shows the
 * device as active, so a restore must not revive it silently. A device already revoked in the backup keeps its time.
 * Returns the number of rows added and the ids that came back active, which is what the admin asked for.
 * allow_private comes back as stored, and a backup from before it has none, which means the device may see private subjects.
 */
async function importDevices(db, devices, errors, reactivate, now) {
  const statements = [];
  const reactivated = [];
  for (const d of devices) {
    const id = typeof d?.id === "string" ? d.id.slice(0, 64) : null;
    if (d && typeof d === "object" && "token" in d) {
      errors.push({ id, error: "A device is only imported with its token hash, never with the token." });
    } else if (!id || typeof d.label !== "string" || !HASH.test(d.token_hash ?? "") || !isTime(d.created_at) || [d.last_used_at, d.revoked_at].some((t) => t !== undefined && t !== null && !isTime(t))) {
      errors.push({ id, error: "A device needs id, label, created_at and a token_hash that is a 64 character SHA-256 hex digest." });
    } else if (d.allow_private !== undefined && d.allow_private !== 0 && d.allow_private !== 1) {
      errors.push({ id, error: "A device's allow_private must be 0 or 1." });
    } else {
      let revokedAt = d.revoked_at ?? now;
      if (reactivate.includes(d.id)) {
        revokedAt = d.revoked_at ?? null;
        if (revokedAt === null) reactivated.push(id);
      }
      statements.push(db.prepare("INSERT OR IGNORE INTO devices (id, label, token_hash, created_at, last_used_at, revoked_at, allow_private) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(id, d.label, d.token_hash, d.created_at, d.last_used_at ?? null, revokedAt, d.allow_private ?? 1));
    }
  }
  if (!statements.length) return { changes: 0, reactivated };
  return { changes: changes(await db.batch(statements)), reactivated };
}

/**
 * Import one page of a v2 document.
 * @param {{DB: any}} env
 * @param {Record<string, any>} body the parsed document
 * @param {{offset: number, limit: number}} page
 * @param {string[]} memoryIds receives the ids that were stored
 * @param {{now?: () => number, ctx?: {waitUntil: (p: Promise<any>) => void}}} [by] now and ctx for the clearing that follows the last page
 */
export async function importV2(env, body, { offset, limit }, memoryIds, { now = Date.now, ctx } = {}) {
  const db = env.DB;
  if (!Array.isArray(body.entries)) throw badRequest("entries must be a list.");
  const lists = Object.fromEntries(["versions", "questions", "links", "link_rejections", "subjects", "devices"].map((k) => [k, body[k] ?? []]));
  for (const [k, v] of Object.entries(lists)) if (!Array.isArray(v)) throw badRequest(`${k} must be a list.`);
  const reactivate = body.reactivate_devices ?? [];
  if (!Array.isArray(reactivate) || !reactivate.every((x) => typeof x === "string")) throw badRequest("reactivate_devices must be a list of device ids.");
  checkChild(lists.versions, "versions", { seq: "number", snapshot: "string", reason: "string", created_at: "number" });
  checkChild(lists.questions, "questions", { position: "number", text: "string", created_at: "number" });
  checkLinks(lists.links, lists.link_rejections);
  // Of two rows with one id, one was checked and the other could be the one that is stored.
  const subjectIds = lists.subjects.map((s) => s?.id).filter((id) => typeof id === "string");
  if (new Set(subjectIds).size !== subjectIds.length) throw badRequest("Two subjects have the same id.");
  // A backup from a newer schema may hold rows this store cannot take, such as a subject kind it does not know. A dropped private
  // subject row would leave its card and members readable by every device, so the whole import is refused before anything is written.
  if (Number.isInteger(body.schema_version)) {
    const mine = Number((await db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").first())?.value ?? 0);
    if (body.schema_version > mine) throw conflict(`This backup is from schema ${body.schema_version} and this store is at ${mine}. Upgrade the Worker and run its migrations first.`, "schema_newer");
  }

  const plan = await planPrivate(db, lists.subjects, body.entries);

  const page = body.entries.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  const ids = page.map((e) => (typeof e?.id === "string" ? e.id : "")).filter(Boolean);
  const { results } = await db.prepare("SELECT id FROM memories WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).all();
  const seen = new Set(results.map((r) => r.id));
  const versionsOf = groupBy(lists.versions);
  const questionsOf = groupBy(lists.questions);

  const subjectOf = new Map(lists.subjects.map((s) => [s?.id, s]));
  const { results: hidden } = await db.prepare("SELECT id FROM subjects WHERE scope = 'private'").all();
  const privateIds = new Set([...hidden, ...plan.map((p) => p.subject).filter((s) => s.scope === "private")].map((s) => s.id));
  const privateLinksOf = groupBy(lists.links.filter((l) => l.link_type === "about" && privateIds.has(l.target_id)), "source_id");

  let links = 0;
  let subjects = 0;
  const errors = [];
  const counts = { imported: 0, skipped: 0, versions: 0, questions: 0 };
  const note = (entry, err) => {
    if (errors.length < MAX_ERRORS) errors.push({ id: typeof entry?.id === "string" ? entry.id.slice(0, 64) : null, error: err instanceof HttpError ? err.message : `The entry could not be stored (${String(err?.message ?? err).slice(0, 120)}).` });
  };
  const store = async (entry, strict = false) => {
    const values = memoryValues(entry);
    seen.add(entry.id);
    const versions = versionsOf.get(entry.id) ?? [];
    const questions = questionsOf.get(entry.id) ?? [];
    const row = subjectOf.has(entry.id) ? subjectStatement(db, subjectOf.get(entry.id), strict) : null;
    const linked = (privateLinksOf.get(entry.id) ?? []).map((l) => linkStatement(db, l));
    const done = await db.batch(statementsFor(db, entry, values, versions, questions, [...linked, ...(row ? [row] : [])]));
    if (row) subjects += done.at(-1).meta.changes;
    if (linked.length) links += changes(done.slice(done.length - linked.length - (row ? 1 : 0), row ? -1 : undefined));
    memoryIds.push(entry.id);
    counts.imported++;
    counts.versions += versions.length;
    counts.questions += questions.length;
  };
  // The cards of hidden subjects first, wherever they are in the document. A failure here stops the import: no member is in yet.
  // shortcut: all of them go in with the first page, one batch each, page them when a store has hundreds of private subjects.
  const early = new Set();
  for (const { subject, entry } of plan) {
    try {
      if (entry) {
        await store(entry, true);
        early.add(entry.id);
      } else {
        const added = (await subjectStatement(db, subject, true).run()).meta.changes;
        if (!added) throw conflict("its card memory is gone");
        subjects += added;
      }
    } catch (err) {
      // Only what the document or the store has wrong is a 409. A database that is busy stays a 5xx, which the restore client tries again.
      const why = String(err?.message ?? err);
      if (!(err instanceof HttpError) && !/constraint/i.test(why)) throw err;
      throw conflict(`The private or proposed subject ${subject.slug.slice(0, 64)} could not be stored (${why.slice(0, 120)}). The import stopped before any other memory of this page went in. Correct the document and retry.`, "private_subject");
    }
  }
  const one = async (entry) => {
    if (early.has(entry?.id)) return;
    if (typeof entry?.id === "string" && seen.has(entry.id)) return void counts.skipped++;
    try {
      await store(entry);
    } catch (err) {
      seen.delete(entry?.id);
      counts.skipped++;
      note(entry, err);
    }
  };
  for (let i = 0; i < page.length; i += PARALLEL) await Promise.all(page.slice(i, i + PARALLEL).map(one));

  const remaining = Math.max(0, body.entries.length - nextOffset);
  let linkRejections = 0;
  let devices = 0;
  let reactivated = [];
  if (remaining === 0) {
    links += await addThenShed(db, lists.links.map((l) => linkStatement(db, l)));
    linkRejections = await importLinkRejections(db, lists.link_rejections);
    subjects += await importSubjects(db, lists.subjects, errors);
    // A backup older than the store may carry links the store has since taken away (the system's links to shared subjects of a memory that
    // is private now, the derived_from links of a brief that was cleared). They come back with the links above, so the two rules that took them
    // away run again over everything: the system's shared links go from memories that have a private link, and a card that cites a memory
    // that may not feed it is blanked. The nightly run does the second one too, for what is left over.
    await db.prepare(SHED_ALL_SQL).run();
    await clearIneligible(env, { now, ctx });
    // The devices are last, so none can read before the store is as private as it was.
    const dev = await importDevices(db, lists.devices, errors, reactivate, Date.now());
    devices = dev.changes;
    reactivated = dev.reactivated;
  }
  return { ok: true, format: 2, ...counts, links, link_rejections: linkRejections, subjects, devices, reactivated_devices: reactivated, errors, next_offset: nextOffset, remaining };
}
