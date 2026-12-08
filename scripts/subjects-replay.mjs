#!/usr/bin/env node
// Replays recent memories through subject assignment and shows what it WOULD link. Without --apply nothing is written to the store.
// It walks GET /admin/subjects/assign-preview a few memories at a time, prints a summary, and saves a random sample of the
// would-be links to a file, so a person can read them and say how many are wrong before SUBJECTS_AUTO is switched on.
//
//   node scripts/subjects-replay.mjs --sample links.tsv            the last 7 days
//   node scripts/subjects-replay.mjs --days 30 --sample links.tsv  the last 30 days
//   node scripts/subjects-replay.mjs --days 3650 --apply           make the links, for memories saved before their subject existed
//
// --apply walks POST /admin/subjects/assign-apply instead and makes the links the preview shows. It needs SUBJECTS and SUBJECTS_AUTO
// on. It never links a private subject: link an old memory to one by hand. Run it without --apply first and read the sample. Both
// send the walk's start time, so votes count only links from before it. A walk that stops early prints its start time and cursor, and
// --before START --cursor CURSOR resumes it with the same start, so links from the first part never vote in the rest. A fresh second
// --apply starts later, so links the first one made can vote, and it may add links the preview did not show.
//
// The sample file has one link a line, tab separated: memory name, snippet, subject slug, confidence, how.
// The snippets are memory text, so keep the file out of any repository.
// Reads ANYMEM_URL and ANYMEM_TOKEN (the admin token, a device token is refused by the route) from the environment, and
// ANYMEM_ACCESS_CLIENT_ID and ANYMEM_ACCESS_CLIENT_SECRET when the Worker sits behind Access.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { urlProblem } from "./subjects-from-people.mjs";

export const SAMPLE_SIZE = 40;
const MAX_PAGES = 5000;

async function call(fetchFn, base, headers, path, method = "GET") {
  // A redirect is never followed, so the token never reaches an address the person did not configure.
  const res = await fetchFn(base + path, { method, headers, redirect: "manual" });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

/** n items picked at random, each once. */
export function sampleOf(items, n, random = Math.random) {
  const pool = [...items];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, n);
}

/** One line of the sample file. A tab or a line break inside a value would break the columns, so each becomes a space. */
export const sampleLine = (l) => [l.name, l.snippet, l.slug, l.confidence, l.how].map((v) => String(v ?? "").replace(/[\t\r\n]+/g, " ")).join("\t");

/**
 * @param {{url: string, headers: Record<string, string>, days?: number, apply?: boolean, cursor?: string, start?: number, before?: number, fetchFn?: typeof fetch, random?: () => number, out?: (line: string) => void}} args
 * @returns {Promise<{seen: number, linking: number, links: number, ambiguous: number, failed: number, sample: string[]}>}
 */
export async function run({ url, headers, days = 7, apply = false, cursor: from = "", fetchFn = fetch, random = Math.random, out = console.log, start = Date.now(), before }) {
  if (before) start = before;
  const route = apply ? "/admin/subjects/assign-apply" : "/admin/subjects/assign-preview";
  const method = apply ? "POST" : "GET";
  const base = url.replace(/\/+$/, "");
  const total = { seen: 0, linking: 0, links: 0, ambiguous: 0, failed: 0 };
  const wouldLink = [];
  let cursor = from;
  let pages = 0;
  // A cursor holds a memory id, which may hold a space or a quote, so it is printed as one shell word.
  const quoted = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;
  const resume = () => `Resume with${apply ? " --apply" : ""} --days ${days} --before ${start}${cursor ? ` --cursor ${quoted(cursor)}` : ""}`;
  do {
    let r;
    try {
      r = await call(fetchFn, base, headers, `${route}?days=${days}&limit=4&before=${start}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, method);
      if (r.status !== 200) throw new Error(`${method} ${route} answered ${r.status} ${r.body?.code ?? r.body?.error ?? ""}`.trim());
    } catch (err) {
      // The pages before this one are done. Without the start and the cursor a person would start the walk over, and a first apply page
      // that failed may still have written, so its rerun needs the same start too.
      throw new Error(`${err.message}. ${resume()}`);
    }
    // The Worker says which start it used (never later than its own clock), and the rest of the walk keeps it.
    if (Number.isSafeInteger(r.body.before) && r.body.before > 0) start = r.body.before;
    for (const m of r.body.memories ?? []) {
      total.seen++;
      if (m.skipped === "error") total.failed++;
      if (m.links.length) total.linking++;
      if (m.ambiguous.length) total.ambiguous++;
      total.links += m.links.length;
      for (const l of m.links) wouldLink.push({ name: m.name ?? "", snippet: m.snippet, slug: l.slug, confidence: l.confidence, how: l.how });
    }
    cursor = r.body.next_cursor ?? "";
    if (++pages > MAX_PAGES && cursor) throw new Error(`${route} did not end after ${MAX_PAGES} pages, so it was stopped. ${resume()}`);
  } while (cursor);
  out(`${total.seen} memories seen in the last ${days} days`);
  out(apply ? `${total.linking} linked, ${total.links} links made` : `${total.linking} would link, ${total.links} links in all`);
  out(`${total.ambiguous} have an ambiguous name and ${apply ? "were linked" : "would link"} to neither`);
  if (total.failed) out(`${total.failed} could not be checked`);
  return { ...total, sample: sampleOf(wouldLink, SAMPLE_SIZE, random).map(sampleLine) };
}

function parseArgs(args) {
  const opts = { days: 7, sample: "", apply: false, cursor: "", before: 0 };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--days" || a === "--sample" || a === "--cursor" || a === "--before") {
      const v = args[++i];
      if (v === undefined) throw new Error(`${a} needs a value.`);
      if (a === "--sample") opts.sample = v;
      else if (a === "--cursor") opts.cursor = v;
      else if (a === "--before") {
        if (!/^\d{1,16}$/.test(v) || Number(v) < 1 || Number(v) > Number.MAX_SAFE_INTEGER) throw new Error("--before must be the start time a stopped walk printed.");
        opts.before = Number(v);
      }
      else {
        if (!/^\d{1,4}$/.test(v) || Number(v) < 1 || Number(v) > 3650) throw new Error("--days must be a whole number from 1 to 3650.");
        opts.days = Number(v);
      }
    } else throw new Error(`Unknown argument ${a}. The options are --days N, --sample FILE, --before START, --cursor CURSOR and --apply.`);
  }
  if (!opts.sample && !opts.apply) throw new Error("Name the file for the sample of would-be links with --sample FILE.");
  return opts;
}

async function main(argv, env) {
  const { days, sample, apply, cursor, before } = parseArgs(argv.slice(2));
  if (!env.ANYMEM_URL || !env.ANYMEM_TOKEN) throw new Error("Set ANYMEM_URL and ANYMEM_TOKEN (the admin token) in the environment.");
  const problem = urlProblem(env.ANYMEM_URL);
  if (problem) throw new Error(`ANYMEM_URL is refused: ${problem}.`);
  const headers = { authorization: `Bearer ${env.ANYMEM_TOKEN}` };
  if (env.ANYMEM_ACCESS_CLIENT_ID) {
    headers["cf-access-client-id"] = env.ANYMEM_ACCESS_CLIENT_ID;
    headers["cf-access-client-secret"] = env.ANYMEM_ACCESS_CLIENT_SECRET ?? "";
  }
  const result = await run({ url: env.ANYMEM_URL, headers, days, apply, cursor, before });
  if (sample) {
    writeFileSync(sample, result.sample.map((l) => `${l}\n`).join(""));
    console.log(`${result.sample.length} ${apply ? "links made" : "would-be links"} written to ${sample}`);
  }
  if (result.failed) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv, process.env).catch((err) => {
    console.error(`subjects-replay failed: ${err.message}`);
    process.exit(1);
  });
}
