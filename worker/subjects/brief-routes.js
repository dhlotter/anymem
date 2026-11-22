// GET /admin/subjects/brief-preview?slug=. Admin only. Builds the brief of one subject the way the nightly step does, from the same
// members, and checks it, then writes nothing: no card, no link, no stale mark. A refused brief is thrown away by the step and its text
// never kept, so this is the one place a person can read what the model wrote and which line a check refused. Each line is also checked
// on its own against the memories it cites, so the reply names the line. It costs one model call and works whatever the switches say.
import { membersSql, nameOf, textOf } from "../cron/briefs.js";
import { badRequest, json, notFound } from "../http.js";
import { buildBrief, checkBrief } from "./brief.js";

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export async function briefPreview({ env, url, memoryIds }) {
  const slug = url.searchParams.get("slug") ?? "";
  if (!SLUG.test(slug)) throw badRequest("slug is required.");
  const row = await env.DB.prepare("SELECT s.id, s.slug, s.kind, s.scope, s.fields, m.description FROM subjects s JOIN memories m ON m.id = s.id WHERE s.slug = ? AND m.deleted_at IS NULL").bind(slug).first();
  if (!row) throw notFound("No subject with that slug.");
  const { results } = await env.DB.prepare(membersSql(row.scope)).bind(row.id).all();
  const members = results.map((m) => ({ ...m, text: textOf(m) }));
  memoryIds.push(row.id, ...members.map((m) => m.id));
  let fields = {};
  try {
    fields = JSON.parse(row.fields) ?? {};
  } catch {
    // unreadable fields are no fields, as in the step
  }
  const answer = await buildBrief(env, { name: nameOf(row), kind: row.kind, fields }, members.map((m) => ({ id: m.id, text: m.text, created_at: m.created_at })));
  if (!answer) return json({ ok: true, slug, members: members.length, answered: false, check: null, lines: [] });
  const lines = answer.lines.map((l) => ({ ...l, check: checkBrief([l], members) }));
  return json({ ok: true, slug, members: members.length, answered: true, check: checkBrief(answer.lines, members), lines });
}
