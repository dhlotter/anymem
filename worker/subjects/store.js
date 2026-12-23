// The subject layer. A subject is a thing memories are about. Its card is an ordinary memory that holds the brief,
// written through the memory store, and a row in `subjects` holds the kind, status, scope, fields and aliases.
// A memory is a member when an `about` link runs from it to the card.
import { badRequest, conflict, notFound } from "../http.js";
import { createStore } from "../memory/store.js";
import { MAX_TAGS, parseMemory } from "../memory/parse.js";
import { LIVE } from "../system.js";
import { DROP_BUILT_TEXT_SQL } from "./clear.js";
import { DROP_PRIVATE_EVIDENCE_SQL, hiddenWhere, mayBeRestricted, SHED_MEMBERS_SQL, SHED_ON_SHARE_SQL } from "./private.js";

export const KINDS = ["person", "pet", "asset", "product", "project", "area", "topic"];
export const STATUSES = ["proposed", "active", "stale", "retired"];
/** The statuses a person may set. The other two belong to the system. */
export const SETTABLE_STATUSES = ["active", "retired"];
export const SCOPES = ["shared", "private"];
/**
 * The keys a subject of each kind may hold. No health or money field is ever allowed on a person. Every kind may hold brief_pinned: a
 * brief written by hand that the nightly step never rebuilds. Saving a brief through update sets it, and null removes it.
 */
export const FIELD_KEYS = {
  person: ["relationship", "known_as", "work", "contact", "birthday", "notes_at", "brief_pinned"],
  pet: ["name", "species", "breed", "born", "vet", "status", "health_note", "notes_at", "brief_pinned"],
  asset: ["type", "name", "identifier", "acquired", "status", "value_note", "notes_at", "brief_pinned"],
  product: ["what", "status", "repo", "url", "notes_at", "brief_pinned"],
  project: ["what", "status", "owner", "repo", "notes_at", "brief_pinned"],
  area: ["what", "status", "notes_at", "brief_pinned"],
  topic: ["what", "notes_at", "brief_pinned"],
};

export const MEMBER_CAP = 200;
const MAX_NAME_CHARS = 80;
const MAX_VALUE_CHARS = 200;
const MAX_ALIASES = 20;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const hasControl = (s) => /\p{Cc}/u.test(s);

function checkText(value, max, what, code) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > max || hasControl(text)) throw badRequest(`${what} must be 1 to ${max} characters without control characters.`, code);
  return text;
}

/** @returns {string} */
export function checkSlug(slug) {
  if (typeof slug !== "string" || slug.length < 2 || slug.length > 40 || !SLUG.test(slug)) {
    throw badRequest("slug must be 2 to 40 characters: lowercase letters and digits, with single dashes between them.", "bad_slug");
  }
  return slug;
}

/** @returns {string} */
export const checkName = (name) => checkText(name, MAX_NAME_CHARS, "name", "bad_name");

/** @returns {string} */
export function checkKind(kind) {
  if (!KINDS.includes(kind)) throw badRequest(`kind must be one of ${KINDS.join(", ")}.`, "bad_kind");
  return kind;
}

/** @returns {string} */
export function checkScope(scope) {
  if (!SCOPES.includes(scope)) throw badRequest(`scope must be one of ${SCOPES.join(", ")}.`, "bad_scope");
  return scope;
}

/** @returns {string} */
export function checkBrief(brief) {
  if (typeof brief !== "string") throw badRequest("brief must be a string.", "bad_brief");
  return brief.trim();
}

/** Lowercase, trimmed, no duplicates. @returns {string[]} */
export function checkAliases(aliases) {
  if (!Array.isArray(aliases) || aliases.length > MAX_ALIASES) throw badRequest(`aliases must be a list of at most ${MAX_ALIASES} names.`, "bad_alias");
  return [...new Set(aliases.map((a) => checkText(a, MAX_NAME_CHARS, "an alias", "bad_alias").toLowerCase()))];
}

/**
 * Merge new field values into the stored ones. A value is a string, null removes the key, a key the kind does not allow is 400 bad_field.
 * Setting a key confirms it again, so it gets a new confirmed_at.
 * @param {string} kind
 * @param {Record<string, {value: string, confirmed_at: number, source: string}>} current
 * @param {unknown} input
 * @param {number} at
 */
export function mergeFields(kind, current, input, at) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw badRequest("fields must be an object.", "bad_field");
  const out = { ...current };
  for (const [key, value] of Object.entries(input)) {
    // Removing a key the subject holds is allowed whatever the kind, so a subject that changes kind can drop a field its new kind does
    // not have. Any other null key is a typo, and a 200 would hide it.
    if (value === null) {
      if (!Object.hasOwn(current, key) && !FIELD_KEYS[kind].includes(key)) throw badRequest(`${key} is not a field of this ${kind}.`, "bad_field");
      delete out[key];
      continue;
    }
    if (!FIELD_KEYS[kind].includes(key)) throw badRequest(`${key} is not a field of a ${kind}. Use ${FIELD_KEYS[kind].join(", ")}.`, "bad_field");
    out[key] = { value: checkText(value, MAX_VALUE_CHARS, `The value of ${key} (send null to remove it)`, "bad_field"), confirmed_at: at, source: "user" };
  }
  return out;
}

/** The one line brief of a proposal. Accepting a proposal, or bringing a dismissed one back, whose brief is still this line clears it. */
export const PROPOSED_BRIEF = "Proposed from conversation, waiting for your click.";

/**
 * The fields of a request with brief_pinned added when the request carries a brief that is not empty and does not say anything about
 * the pin itself. Anything that is not an object comes back as it is, and mergeFields refuses it.
 */
function withPin(fields, brief) {
  if (!brief) return fields;
  if (fields === undefined) return { brief_pinned: "yes" };
  if (fields === null || typeof fields !== "object" || Array.isArray(fields) || "brief_pinned" in fields) return fields;
  return { ...fields, brief_pinned: "yes" };
}

/** The text of a card memory. The name line is the slug, the description holds the display name. */
const cardContent = ({ slug, kind, name, brief }) => `---\nname: ${slug}\ndescription: ${kind} card for ${name}\nmetadata:\n  type: project\n---\n\n${brief}`;

const CARD_DESCRIPTION = new RegExp(`^(?:${KINDS.join("|")}) card for (.+)$`, "s");
/**
 * The display name sits in the card's description after "<kind> card for ". Any kind's prefix counts, so a card version from before a
 * kind change (an undo) or a half written one still gives the name. A card that was edited by hand falls back to the slug.
 */
export const nameOf = (row) => CARD_DESCRIPTION.exec(row.description ?? "")?.[1] ?? row.slug;

const PICK = "s.id, s.slug, s.kind, s.status, s.scope, s.fields, s.aliases, s.created_at, s.updated_at, s.built_at, s.stale_reason, m.description, m.body, m.updated_at AS card_updated_at";

/**
 * @param {any} db the D1 binding
 * @param {() => number} [now] milliseconds
 */
export function createSubjectStore(db, now = Date.now) {
  const memories = createStore(db, now);

  const shape = (row, memberCount) => ({
    id: row.id,
    slug: row.slug,
    kind: row.kind,
    status: row.status,
    scope: row.scope,
    name: nameOf(row),
    aliases: JSON.parse(row.aliases),
    fields: JSON.parse(row.fields),
    member_count: memberCount,
    updated_at: row.updated_at,
    // When the system last built the brief, and why it is stale (a failed check, a model that did not answer, members that changed).
    built_at: row.built_at ?? null,
    stale_reason: row.stale_reason ?? "",
  });

  /** Live memories with an about link to each card, by card id. */
  async function counts(ids, actor) {
    if (!ids.length) return new Map();
    const restricted = mayBeRestricted(actor);
    const hidden = restricted ? ` AND NOT ${hiddenWhere("m.id")}` : "";
    const args = restricted ? [JSON.stringify(ids), actor.id] : [JSON.stringify(ids)];
    const { results } = await db.prepare(`SELECT l.target_id AS id, COUNT(*) AS n FROM links l JOIN memories m ON m.id = l.source_id WHERE l.link_type = 'about' AND l.target_id IN (SELECT value FROM json_each(?)) AND m.${LIVE}${hidden} GROUP BY l.target_id`).bind(...args).all();
    return new Map(results.map((r) => [r.id, r.n]));
  }

  /** The row of a subject whose card is not in the trash, found by id or by slug. */
  const row = (where, value) => db.prepare(`SELECT ${PICK} FROM subjects s JOIN memories m ON m.id = s.id WHERE m.deleted_at IS NULL AND s.${where} = ?`).bind(value).first();

  /** The id of a subject, from the id or the slug the caller sent. Null when there is none. */
  async function idOf({ id, slug }) {
    const found = typeof id === "string" && id ? await row("id", id) : typeof slug === "string" && slug ? await row("slug", slug) : null;
    return found?.id ?? null;
  }

  async function get(id, actor) {
    const found = await row("id", id);
    if (!found) return null;
    const restricted = mayBeRestricted(actor);
    const hidden = restricted ? ` AND NOT ${hiddenWhere("m.id")}` : "";
    const args = restricted ? [id, actor.id, MEMBER_CAP] : [id, MEMBER_CAP];
    const { results } = await db.prepare(`SELECT m.id, m.name, m.updated_at FROM links l JOIN memories m ON m.id = l.source_id WHERE l.target_id = ? AND l.link_type = 'about' AND m.${LIVE}${hidden} ORDER BY m.updated_at DESC, m.id DESC LIMIT ?`).bind(...args).all();
    return { ...shape(found, (await counts([id], actor)).get(id) ?? 0), brief: found.body, members: results.map((r) => ({ id: r.id, name: r.name, updated_at: r.updated_at })) };
  }

  return {
    idOf,
    get,

    /**
     * Make a subject: the card memory first (origin system), then the row. A slug that is taken is 409 subject_exists.
     * @param {{slug: string, kind: string, name: string, brief?: string, fields?: unknown, aliases?: unknown, scope?: string, harness?: string}} f the harness is the caller's name from the request header, never from the body
     */
    async create(f) {
      const slug = checkSlug(f.slug);
      const kind = checkKind(f.kind);
      const name = checkName(f.name);
      const brief = f.brief === undefined ? "" : checkBrief(f.brief);
      const aliases = f.aliases === undefined ? [] : checkAliases(f.aliases);
      const scope = f.scope === undefined ? "shared" : checkScope(f.scope);
      const at = now();
      // A person who writes a brief at creation wrote it by hand, so the nightly step leaves it alone.
      const given = withPin(f.fields, brief);
      const fields = given === undefined ? {} : mergeFields(kind, {}, given, at);
      const taken = () => conflict(`A subject with the slug ${slug} exists already.`, "subject_exists");
      if (await db.prepare("SELECT 1 AS n FROM subjects WHERE slug = ?").bind(slug).first()) throw taken();
      const parsed = await parseMemory(cardContent({ slug, kind, name, brief }), ["subject", `subject:${slug}`, `subject-kind:${kind}`]);
      const card = await memories.create({ ...parsed, origin: "system", harness: f.harness ?? "" });
      try {
        await db.prepare("INSERT INTO subjects (id, slug, kind, status, scope, fields, aliases, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?)").bind(card.id, slug, kind, scope, JSON.stringify(fields), JSON.stringify(aliases), at, at).run();
      } catch (err) {
        // Two requests for one slug: the loser's card goes to the trash, and the nightly purge removes it.
        await memories.softDelete(card.id).catch(() => {});
        if (/UNIQUE constraint failed: subjects/.test(String(err?.message))) throw taken();
        throw err;
      }
      return get(card.id);
    },

    /**
     * Change a subject. fields merge (null removes a key), aliases replace the list, a new brief or name writes a new version of the card.
     * A new kind is refused while the subject holds a field the new kind does not have, so no field is lost on the way.
     * @param {string} id
     * @param {{name?: string, kind?: string, brief?: string, fields?: unknown, aliases?: unknown, scope?: string, status?: string}} f
     */
    async update(id, f) {
      const cur = await row("id", id);
      if (!cur) throw notFound("No subject with that id or slug.");
      const set = {};
      const at = now();
      if (f.scope !== undefined) set.scope = checkScope(f.scope);
      if (f.status !== undefined) {
        if (!SETTABLE_STATUSES.includes(f.status)) throw badRequest(`status must be one of ${SETTABLE_STATUSES.join(", ")}. The other statuses are set by the system.`, "bad_status");
        set.status = f.status;
      }
      if (f.aliases !== undefined) set.aliases = JSON.stringify(checkAliases(f.aliases));
      const kind = f.kind === undefined ? cur.kind : checkKind(f.kind);
      const rekind = kind !== cur.kind;
      // The card says the kind too, in its description and its subject-kind tag. An undo of the card can bring back an old kind in
      // either, so asking for the kind the row holds writes both again when one is off.
      // Read only when the card may be written: an edit of aliases, scope or status alone never needs them.
      const maybeCard = f.kind !== undefined || f.name !== undefined || f.brief !== undefined || (f.status === "active" && cur.status === "retired");
      const cardTags = maybeCard ? (await db.prepare("SELECT tag FROM memory_tags WHERE memory_id = ?").bind(id).all()).results.map((r) => r.tag) : [];
      const recard = rekind || (f.kind !== undefined && (!String(cur.description ?? "").startsWith(`${kind} card for `) || !cardTags.includes(`subject-kind:${kind}`)));
      const name = f.name === undefined ? nameOf(cur) : checkName(f.name);
      // A dismissed proposal that comes back is a subject now, and the one line the system wrote is not a brief, the same as when it is accepted.
      const revived = f.status === "active" && cur.status === "retired" && f.brief === undefined && cur.body.trim() === PROPOSED_BRIEF;
      const brief = f.brief !== undefined ? checkBrief(f.brief) : revived ? "" : cur.body;
      // A changed brief was written by a person, so it is pinned too, unless the same request says otherwise.
      const written = f.brief !== undefined && brief !== cur.body.trim();
      const fieldsIn = written ? withPin(f.fields, brief) : f.fields;
      // The person's brief replaces whatever the nightly build failed on, and the nightly step never looks at a pinned subject again, so
      // the failure goes now: a stale subject is active again and its reason is cleared.
      // The promotion is decided in the UPDATE, so a retire that lands between this read and the write is not undone.
      const promote = written && f.status === undefined;
      if (written) set.stale_reason = "";
      const fieldsNow = fieldsIn === undefined ? JSON.parse(cur.fields) : mergeFields(kind, JSON.parse(cur.fields), fieldsIn, at);
      if (fieldsIn !== undefined) set.fields = JSON.stringify(fieldsNow);
      if (rekind) {
        const kept = Object.keys(fieldsNow).filter((key) => !FIELD_KEYS[kind].includes(key));
        if (kept.length) throw badRequest(`A ${kind} has no field ${kept.join(", ")}. Send it as null to remove it.`, "bad_field");
        set.kind = kind;
      }
      // The person's text cites no memory. The links of an earlier system build go in the same batch as the new text, or forgetting a
      // memory that build cited would blank the person's own brief and its versions. The built text goes from the history with them.
      const own = written ? [db.prepare(DROP_BUILT_TEXT_SQL).bind(id), db.prepare("DELETE FROM links WHERE source_id = ? AND link_type = 'derived_from'").bind(id)] : [];
      // The kind is in the card's description and its subject-kind tag, so every new version of the card writes both with the row's
      // kind, and a name or brief edit after an undo cannot leave the tag behind. Its other tags stay.
      const others = cardTags.filter((t) => !t.startsWith("subject-kind:"));
      const tags = [...others, `subject-kind:${kind}`];
      set.updated_at = at;
      const columns = Object.keys(set);
      // The kind and the fields were checked against each other as they were read. When either changes, the row must still hold what was
      // read, or a write between the read and this one could leave a field the kind does not have. A row that changed gets a NULL kind,
      // which the NOT NULL constraint refuses, so the whole batch (the card too) is rolled back and the caller gets stale_update.
      const guarded = rekind || fieldsIn !== undefined;
      const plain = columns.filter((c) => c !== "kind");
      const guard = guarded ? ", kind = CASE WHEN kind = ? AND fields = ? THEN ? ELSE NULL END" : "";
      const lift = promote ? ", status = CASE WHEN status = 'stale' THEN 'active' ELSE status END" : "";
      const save = db.prepare(`UPDATE subjects SET ${plain.map((c) => `${c} = ?`).join(", ")}${lift}${guard} WHERE id = ?`).bind(...plain.map((c) => set[c]), ...(guarded ? [cur.kind, cur.fields, kind] : []), id);
      // A dismissed proposal that comes back turns into a shared subject, so evidence memories that have a private link since lose their link first.
      // A private subject that turns shared the same: its members that also belong to another private subject lose the system's link to it.
      const first = [];
      if (f.status === "active" && cur.status === "retired") first.push(db.prepare(`${DROP_PRIVATE_EVIDENCE_SQL} AND EXISTS (SELECT 1 FROM memories WHERE id = ? AND status = 'pending')`).bind(id, id));
      if (f.scope === "shared" && cur.scope === "private") first.push(db.prepare(SHED_ON_SHARE_SQL).bind(id, id));
      // A subject that turns private hides its members in the same moment, so the system's links from them to shared subjects go with the scope.
      if (f.scope === "private") first.push(db.prepare(SHED_MEMBERS_SQL).bind(id, id));
      // The card and the subject row are written in one batch, so a kind change can never leave the card and the row disagreeing.
      // The card write carries the revision that was read, so a clear (a forget, a move to private) between the read and this write is never undone.
      const writesCard = f.name !== undefined || f.brief !== undefined || revived || recard;
      // The kind tag needs a place. A card whose other tags fill every place lost its kind tag by hand, and the edit says so. Hashtags a new brief adds are counted later, by parseMemory.
      if (writesCard && others.length >= MAX_TAGS && !cardTags.includes(`subject-kind:${kind}`)) throw badRequest(`This card has ${others.length} other tags, so its subject-kind tag does not fit. Remove one and retry.`, "bad_tag");
      try {
        if (writesCard) await memories.update({ id, content: cardContent({ slug: cur.slug, kind, name, brief }), tags, ifUpdatedAt: cur.card_updated_at, extra: [...own, ...first, save] });
        else if (first.length) await db.batch([...first, save]);
        else await save.run();
      } catch (err) {
        if (/NOT NULL constraint failed: subjects\.kind/.test(String(err?.message))) throw conflict("The subject changed since it was read. Read it again and retry.", "stale_update");
        throw err;
      }
      // A dismissed proposal still has a pending card. Bringing the subject back makes the card active too, or recall would never offer it.
      if (f.status === "active" && (await db.prepare("SELECT status FROM memories WHERE id = ?").bind(id).first())?.status === "pending") await memories.setStatus(id, "active");
      return get(id);
    },

    /**
     * Fold FROM into INTO in one batch: every about link to FROM is copied to INTO with its author and its time, FROM's aliases join
     * INTO's, and FROM is retired. Both must be in use and of one scope. The batch checks both rows again as it writes, so a scope,
     * status or alias change between the read and the write fails the whole fold (409 stale_update) and changes nothing.
     * @returns {Promise<{moved: number, aliases: string[]}>} how many links INTO gained, and the aliases that moved
     */
    async fold(fromId, intoId) {
      if (fromId === intoId) throw badRequest("FROM and INTO are the same subject.", "same_subject");
      const [from, into] = [await row("id", fromId), await row("id", intoId)];
      if (!from || !into) throw notFound("No subject with that id or slug.");
      // A card still pending is a proposal whatever its row says, and links to a proposal never count as shared (subjects/private.js),
      // so copying them onto a real subject would show members a closed device may not see.
      const pending = (await db.prepare("SELECT id FROM memories WHERE id IN (?, ?) AND status = 'pending'").bind(fromId, intoId).all()).results.map((r) => r.id);
      for (const s of [from, into]) {
        if (!["active", "stale"].includes(s.status) || pending.includes(s.id)) throw conflict(`${s.slug} is ${pending.includes(s.id) ? "a proposal" : s.status}, not in use. Accept or bring it back first.`, "not_in_use");
      }
      // A shared subject that took in a private one's members would show them to every device.
      if (from.scope !== into.scope) throw conflict(`${from.slug} is ${from.scope} and ${into.slug} is ${into.scope}. Make their scopes match first.`, "scope_mismatch");
      const have = JSON.parse(into.aliases);
      // The aliases move. The name and slug do not, because a short name such as play would link every memory that says it.
      const moved = JSON.parse(from.aliases).filter((a) => !have.includes(a));
      if (have.length + moved.length > MAX_ALIASES) throw badRequest(`${into.slug} would have ${have.length + moved.length} aliases and a subject takes at most ${MAX_ALIASES}. Remove some first.`, "bad_alias");
      const at = now();
      // A row that changed since it was read gets a NULL kind, which the NOT NULL constraint refuses, so the batch rolls back.
      const still = (s) =>
        db.prepare(
          `UPDATE subjects SET kind = CASE WHEN scope = ? AND status IN ('active', 'stale') AND aliases = ?
             AND EXISTS (SELECT 1 FROM memories c WHERE c.id = subjects.id AND c.deleted_at IS NULL AND c.status <> 'pending') THEN kind ELSE NULL END WHERE id = ?`,
        ).bind(s.scope, s.aliases, s.id);
      try {
        const res = await db.batch([
          still(from),
          still(into),
          // Author and time come along, so a fold of links the system made is not a person's grouping run, and a link the person
          // removed from INTO before (a rejection) is not made again.
          db.prepare(
            `INSERT OR IGNORE INTO links (source_id, target_id, link_type, created_at, made_by, confidence)
             SELECT l.source_id, ?, 'about', l.created_at, l.made_by, l.confidence FROM links l
             WHERE l.target_id = ? AND l.link_type = 'about' AND l.source_id <> ?
               AND NOT EXISTS (SELECT 1 FROM link_rejections r WHERE r.source_id = l.source_id AND r.target_id = ? AND r.link_type = 'about')`,
          ).bind(intoId, fromId, intoId, intoId),
          // A member the person linked to FROM keeps a person's link on INTO, even where the system had linked it there already, so the
          // system can never shed it. It takes the time of the person's link, so the grouping watermark does not move to the system's.
          db.prepare(
            `UPDATE links SET made_by = 'user', confidence = NULL,
               created_at = (SELECT f.created_at FROM links f WHERE f.source_id = links.source_id AND f.target_id = ? AND f.link_type = 'about')
             WHERE target_id = ? AND link_type = 'about' AND made_by = 'system'
               AND source_id IN (SELECT source_id FROM links WHERE target_id = ? AND link_type = 'about' AND made_by <> 'system')`,
          ).bind(fromId, intoId, fromId),
          db.prepare("UPDATE subjects SET aliases = ?, updated_at = ? WHERE id = ?").bind(JSON.stringify([...have, ...moved]), at, intoId),
          db.prepare("UPDATE subjects SET status = 'retired', updated_at = ? WHERE id = ?").bind(at, fromId),
        ]);
        return { moved: res[2].meta.changes, aliases: moved };
      } catch (err) {
        if (/NOT NULL constraint failed: subjects\.kind/.test(String(err?.message))) throw conflict("A subject changed since it was read. Run fold again.", "stale_update");
        throw err;
      }
    },

    /**
     * Subjects newest updated first. q is a case blind piece of the slug, the name or an alias.
     * @param {{kind?: string, status?: string, scope?: string, q?: string}} [f]
     * @param {{kind: string, id: string}} [actor]
     */
    async list({ kind, status, scope, q } = {}, actor) {
      const where = ["m.deleted_at IS NULL"];
      const args = [];
      for (const [column, value] of [["kind", kind], ["status", status], ["scope", scope]]) {
        if (value) (where.push(`s.${column} = ?`), args.push(value));
      }
      const { results } = await db.prepare(`SELECT ${PICK} FROM subjects s JOIN memories m ON m.id = s.id WHERE ${where.join(" AND ")} ORDER BY s.updated_at DESC, s.id DESC LIMIT 1000`).bind(...args).all();
      const needle = q?.trim().toLowerCase();
      const rows = needle ? results.filter((r) => [r.slug, nameOf(r), ...JSON.parse(r.aliases)].some((t) => t.toLowerCase().includes(needle))) : results;
      const n = await counts(rows.map((r) => r.id), actor);
      return rows.map((r) => shape(r, n.get(r.id) ?? 0));
    },
  };
}
