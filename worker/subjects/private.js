// The private rule, in one place. A device token whose device has allow_private 0 never sees a private subject, its card
// memory, or a memory whose only about links go to private subjects. The admin token, a browser login and a device with
// allow_private 1 see everything. A proposal nobody accepted yet is hidden from a closed device as well. Every route that returns a memory or a subject asks this module, none repeats the rule.
// Each call is one query, however many ids it is given, and an actor that sees everything costs no query at all.

/** True for an actor the rule can hide things from: a device token. The admin token and a browser login never are. */
export const mayBeRestricted = (actor) => actor?.kind === "device";

/**
 * SQL that is true when the device may see private subjects. A device row that cannot be found does not, so the rule fails closed.
 * Bind the device id once for each time the text is used.
 */
export const SEES_PRIVATE_SQL = "EXISTS (SELECT 1 FROM devices WHERE id = ? AND allow_private = 1)";

// A proposal is a subject the system suggested and nobody accepted: its row is `proposed`, or it was dismissed and its card is still
// pending. A closed device never sees one (not the card, not the links to it), and a link to one never counts as a shared link, so it
// cannot un-hide a memory that also belongs to a private subject. A proposal is always scope shared, so scope alone would not hide it.
const PROPOSAL = (t) => `(${t}.status = 'proposed' OR EXISTS (SELECT 1 FROM memories pc WHERE pc.id = ${t}.id AND pc.status = 'pending'))`;
// The memory is the card of a private subject or of a proposal, or it has an about link to a private subject and none to a shared one.
const ABOUT = (col, cond) => `EXISTS (SELECT 1 FROM links l JOIN subjects s ON s.id = l.target_id WHERE l.source_id = ${col} AND l.link_type = 'about' AND ${cond})`;
// A shared subject only un-hides a member that also belongs to a private one while it is in use: active or stale, its card neither pending nor
// trashed. A retired or trashed shared subject keeps its links as history, and a link nobody can see must not be the thing that makes a private member readable.
const SHARES = (t) => `${t}.scope <> 'private' AND ${t}.status IN ('active', 'stale') AND NOT EXISTS (SELECT 1 FROM memories sc WHERE sc.id = ${t}.id AND (sc.status = 'pending' OR sc.deleted_at IS NOT NULL))`;
/** SQL that is true for a memory (the column that holds its id) a shared brief may not use: a member of a private subject, or the card of one. */
export const IN_PRIVATE = (id) => `(EXISTS (SELECT 1 FROM links x JOIN subjects p ON p.id = x.target_id WHERE x.source_id = ${id} AND x.link_type = 'about' AND p.scope = 'private') OR EXISTS (SELECT 1 FROM subjects o WHERE o.id = ${id} AND o.scope = 'private'))`;
// A shared card whose brief cites a member of a private subject. The clear that removes such a brief comes after the link in some paths and can
// fail, so the card, its history and its search text are hidden from the moment the link exists until the brief is gone.
const CITES_PRIVATE = (t) => `EXISTS (SELECT 1 FROM links d WHERE d.source_id = ${t}.id AND d.link_type = 'derived_from' AND ${IN_PRIVATE("d.target_id")})`;
const HIDDEN_FOR = (col) => `NOT ${SEES_PRIVATE_SQL} AND (EXISTS (SELECT 1 FROM subjects c WHERE c.id = ${col} AND (c.scope = 'private' OR ${PROPOSAL("c")} OR ${CITES_PRIVATE("c")})) OR (${ABOUT(col, "s.scope = 'private'")} AND NOT ${ABOUT(col, SHARES("s"))}))`;
const HIDDEN_SQL = `SELECT j.value AS id FROM json_each(?) j WHERE ${HIDDEN_FOR("j.value")}`;

/**
 * SQL that is true for a row the device may not see, for paging in SQL so a page and its cursor never name a hidden row.
 * Bind the device id once. Use it only for a device actor.
 * @param {string} col the column that holds the memory id
 */
export const hiddenWhere = (col) => `(${HIDDEN_FOR(col)})`;

/** True when the actor may see private subjects: anyone but a device, and a device with allow_private on. Costs one query for a device. */
export async function seesPrivate(db, actor) {
  if (!mayBeRestricted(actor)) return true;
  return Boolean(await db.prepare(`SELECT 1 AS n WHERE ${SEES_PRIVATE_SQL}`).bind(actor.id).first());
}

/**
 * The ids the actor may not see.
 * @param {any} db
 * @param {string[]} ids
 * @param {{kind: string, id: string} | undefined} actor
 * @returns {Promise<Set<string>>}
 */
export async function hiddenIds(db, ids, actor) {
  if (!mayBeRestricted(actor) || !ids.length) return new Set();
  const { results } = await db.prepare(HIDDEN_SQL).bind(JSON.stringify([...new Set(ids)]), actor.id).all();
  return new Set(results.map((r) => r.id));
}

/** @returns {Promise<boolean>} */
export async function canSee(db, id, actor) {
  return !(await hiddenIds(db, [id], actor)).has(id);
}

/**
 * What read returns, or null when the actor may not see the id. It is asked before and after the read: a card that is hidden until its brief is
 * cleared becomes visible the moment the clear commits, and a text that was read just before that must not pass on the later answer.
 */
export async function readVisible(db, id, actor, read) {
  if (!(await canSee(db, id, actor))) return null;
  const found = await read();
  return found && (await canSee(db, id, actor)) ? found : null;
}

/** The rows the actor may see, in their order. idOf says where a row keeps the memory id. */
export async function visibleOnly(db, rows, actor, idOf = (r) => r.id) {
  const hidden = await hiddenIds(db, rows.map(idOf), actor);
  return hidden.size ? rows.filter((r) => !hidden.has(idOf(r))) : rows;
}

/**
 * SQL that deletes the about links of one proposed card whose source memory has an about link to a private subject. Bind the card id.
 * A proposal is invisible to a closed device, so a memory that got a private link after it was proposed is hidden. Once the card is
 * accepted (or brought back) it is a shared subject, and the link would make that memory visible. So the link goes first. Only a link the
 * system made goes: a link a person made is theirs, and the system never deletes it.
 */
export const DROP_PRIVATE_EVIDENCE_SQL = `DELETE FROM links WHERE target_id = ? AND link_type = 'about' AND made_by = 'system'
  AND source_id IN (SELECT x.source_id FROM links x JOIN subjects p ON p.id = x.target_id WHERE x.link_type = 'about' AND p.scope = 'private')`;

/**
 * SQL that gives a memory the about links of the one it replaces, when that one belongs to a private subject. Bind the new id, the old id,
 * the new id, the old id, the new id and the old id. All its about links go along, so the new memory is readable by exactly the devices that
 * could read the old one. When the new one also belongs to a private subject the old one did not, only the private links go along: a copied
 * link to a shared subject would make it readable. So run it after the statements that give the new memory its own private links.
 */
export const INHERIT_PRIVATE_SQL = `INSERT OR IGNORE INTO links (source_id, target_id, link_type, created_at, made_by, confidence)
  SELECT ?, target_id, link_type, created_at, made_by, confidence FROM links WHERE source_id = ? AND link_type = 'about'
    AND EXISTS (SELECT 1 FROM memories WHERE id = ?)
    AND EXISTS (SELECT 1 FROM links x JOIN subjects p ON p.id = x.target_id WHERE x.source_id = ? AND x.link_type = 'about' AND p.scope = 'private')
    AND (target_id IN (SELECT id FROM subjects WHERE scope = 'private')
      OR NOT EXISTS (SELECT 1 FROM links n JOIN subjects np ON np.id = n.target_id WHERE n.source_id = ? AND n.link_type = 'about' AND np.scope = 'private'
        AND n.target_id NOT IN (SELECT target_id FROM links WHERE source_id = ? AND link_type = 'about')))`;

/** SQL that deletes the links the system made from the members of one subject (bind its id twice) to subjects that are not private. For a subject that has just become private. */
export const SHED_MEMBERS_SQL = `DELETE FROM links WHERE link_type = 'about' AND made_by = 'system' AND target_id <> ?
  AND source_id IN (SELECT source_id FROM links WHERE target_id = ? AND link_type = 'about')
  AND target_id IN (SELECT id FROM subjects WHERE scope <> 'private')`;

/**
 * SQL that deletes the links the system made to one subject (bind its id twice) from members that also belong to another private
 * subject. For a subject that has just become shared: until now it was private, and a member of it that is also in another private subject
 * was hidden. A link to a shared subject makes a memory visible to every device, so the system's link goes, the same as when a proposal is accepted.
 */
export const SHED_ON_SHARE_SQL = `DELETE FROM links WHERE target_id = ? AND link_type = 'about' AND made_by = 'system'
  AND source_id IN (SELECT x.source_id FROM links x JOIN subjects p ON p.id = x.target_id WHERE x.link_type = 'about' AND p.scope = 'private' AND x.target_id <> ?)`;

/**
 * SQL that deletes the links the system made to subjects that are not private from every memory that has an about link to a private
 * subject (no binds). For a store that was just restored from an older backup, whose links may predate a private link.
 */
export const SHED_ALL_SQL = `DELETE FROM links WHERE link_type = 'about' AND made_by = 'system'
  AND target_id IN (SELECT id FROM subjects WHERE scope <> 'private')
  AND source_id IN (SELECT x.source_id FROM links x JOIN subjects p ON p.id = x.target_id WHERE x.link_type = 'about' AND p.scope = 'private')`;
