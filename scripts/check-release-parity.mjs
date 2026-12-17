#!/usr/bin/env node
// Verifies release tag-to-manifest parity across all version manifests, Worker docs, and CHANGELOG.md.
// Optionally extracts the matching CHANGELOG.md section as release notes (--extract-notes <path>).
//
// Usage:
//   node scripts/check-release-parity.mjs
//   RELEASE_TAG=v2.4.0 node scripts/check-release-parity.mjs
//   RELEASE_TAG=v2.4.0 node scripts/check-release-parity.mjs --extract-notes dist/RELEASE_NOTES.md
//   node scripts/check-release-parity.mjs --self-test
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_TAG_RE = /^v([0-9]+\.[0-9]+\.[0-9]+)$/;
const VERSION_JS_RE = /^export const VERSION = "([0-9]+\.[0-9]+\.[0-9]+)";$/m;

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readWorkerVersion(root) {
  const text = readFileSync(join(root, "worker/version.js"), "utf8");
  const m = text.match(VERSION_JS_RE);
  if (!m) {
    throw new Error("worker/version.js does not contain a valid `export const VERSION = \"X.Y.Z\";` declaration");
  }
  return m[1];
}

function extractChangelogSection(changelogText, version) {
  const headingRe = new RegExp(`^## \\[${escapeRe(version)}\\](?:\\s+.*)?$`, "m");
  const match = headingRe.exec(changelogText);
  if (!match) return null;
  const start = match.index + match[0].length;
  const rest = changelogText.slice(start);
  const nextHeading = /^## \[/m.exec(rest);
  const body = (nextHeading ? rest.slice(0, nextHeading.index) : rest).trim();
  return body;
}

function checkParity(root, rawTag) {
  const errors = [];
  let workerVersion;
  try {
    workerVersion = readWorkerVersion(root);
  } catch (err) {
    return { ok: false, version: null, tag: rawTag || null, notes: null, errors: [err.message] };
  }

  const tag = rawTag && rawTag.length > 0 ? rawTag : `v${workerVersion}`;
  const tagMatch = SEMVER_TAG_RE.exec(tag);
  if (!tagMatch) {
    return {
      ok: false,
      version: null,
      tag,
      notes: null,
      errors: [`Invalid release tag "${tag}": must match ^v[0-9]+\\.[0-9]+\\.[0-9]+$`],
    };
  }
  const expected = tagMatch[1];

  if (workerVersion !== expected) {
    errors.push(`worker/version.js declares "${workerVersion}", expected "${expected}"`);
  }

  const jsonManifests = [
    "worker/package.json",
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    "gemini-extension.json",
  ];
  for (const rel of jsonManifests) {
    try {
      const parsed = JSON.parse(readFileSync(join(root, rel), "utf8"));
      if (parsed.version !== expected) {
        errors.push(`${rel} declares version "${parsed.version}", expected "${expected}"`);
      }
    } catch (err) {
      errors.push(`${rel} could not be read or parsed: ${err.message}`);
    }
  }

  const docRe = new RegExp(`^Version ${escapeRe(expected)}[ .]`, "m");
  for (const rel of ["worker/README.md", "worker/ARCHITECTURE.md"]) {
    try {
      const text = readFileSync(join(root, rel), "utf8");
      if (!docRe.test(text)) {
        errors.push(`${rel} does not declare "Version ${expected}"`);
      }
    } catch (err) {
      errors.push(`${rel} could not be read: ${err.message}`);
    }
  }

  let notes = null;
  try {
    const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    notes = extractChangelogSection(changelog, expected);
    if (notes === null) {
      errors.push(`CHANGELOG.md has no "## [${expected}]" release section`);
    } else if (notes.length === 0) {
      errors.push(`CHANGELOG.md section "## [${expected}]" is empty`);
    }
  } catch (err) {
    errors.push(`CHANGELOG.md could not be read: ${err.message}`);
  }

  return { ok: errors.length === 0, version: expected, tag, notes, errors };
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), "release-parity-test-"));
  let checks = 0;
  let failed = 0;
  const check = (name, ok, detail = "") => {
    checks++;
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `  ${detail}`}`);
  };

  const writeFixture = (rel, content) => {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  };

  const seed = (ver = "2.4.0") => {
    writeFixture("worker/version.js", `// Keep in step with package.json.\nexport const VERSION = "${ver}";\n`);
    writeFixture("worker/package.json", JSON.stringify({ name: "anymem-worker", version: ver }, null, 2) + "\n");
    writeFixture(".claude-plugin/plugin.json", JSON.stringify({ name: "anymem", version: ver }, null, 2) + "\n");
    writeFixture(".codex-plugin/plugin.json", JSON.stringify({ name: "anymem", version: ver }, null, 2) + "\n");
    writeFixture("gemini-extension.json", JSON.stringify({ name: "anymem", version: ver }, null, 2) + "\n");
    writeFixture("worker/README.md", `# Worker\n\nVersion ${ver} (docs).\n`);
    writeFixture("worker/ARCHITECTURE.md", `# Arch\n\nVersion ${ver}. Details.\n`);
    writeFixture("CHANGELOG.md", `# Changelog\n\n## [Unreleased]\n\nWIP.\n\n## [${ver}] 2026-12-07\n\nRelease notes for ${ver}.\n\n## [2.3.0] 2026-11-04\n\nOlder notes.\n`);
  };

  try {
    seed("2.4.0");
    const okRes = checkParity(dir, "v2.4.0");
    check("matching tag passes and extracts changelog notes", okRes.ok && okRes.notes === "Release notes for 2.4.0.", JSON.stringify(okRes));

    const defaultRes = checkParity(dir, "");
    check("omitted tag defaults to worker/version.js", defaultRes.ok && defaultRes.tag === "v2.4.0", JSON.stringify(defaultRes));

    const badTag = checkParity(dir, "v2.4.0; echo pwned");
    check("non-semver tag is rejected", !badTag.ok && badTag.errors[0].includes("Invalid release tag"), JSON.stringify(badTag));

    const wrongTag = checkParity(dir, "v2.5.0");
    check("mismatched tag fails parity check", !wrongTag.ok && wrongTag.errors.length >= 6, JSON.stringify(wrongTag));

    writeFixture("gemini-extension.json", JSON.stringify({ name: "anymem", version: "1.0.0" }, null, 2) + "\n");
    const geminiDrift = checkParity(dir, "v2.4.0");
    check("gemini-extension.json drift fails parity check", !geminiDrift.ok && geminiDrift.errors.some((e) => e.includes("gemini-extension.json")), JSON.stringify(geminiDrift));

    seed("2.4.0");
    writeFixture("CHANGELOG.md", "# Changelog\n\n## [Unreleased]\n\nWIP.\n");
    const missingChangelog = checkParity(dir, "v2.4.0");
    check("missing CHANGELOG.md section fails parity check", !missingChangelog.ok && missingChangelog.errors.some((e) => e.includes("CHANGELOG.md")), JSON.stringify(missingChangelog));

    console.log(`${checks - failed} of ${checks} self-test checks passed`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return failed;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);

if (args.includes("--self-test")) {
  process.exit(selfTest() ? 1 : 0);
}

let rawTag = process.env.RELEASE_TAG || "";
let extractNotesPath = "";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--tag" && i + 1 < args.length) {
    rawTag = args[++i];
  } else if (args[i] === "--extract-notes" && i + 1 < args.length) {
    extractNotesPath = args[++i];
  } else {
    console.error(`Unknown argument: ${args[i]}`);
    process.exit(2);
  }
}

const result = checkParity(ROOT, rawTag);
if (!result.ok) {
  for (const err of result.errors) {
    console.error(`FAIL: ${err}`);
  }
  process.exit(1);
}

if (extractNotesPath) {
  const outPath = resolve(ROOT, extractNotesPath);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${result.notes}\n`, "utf8");
}

console.log(`ok: release ${result.tag} matches all manifests, docs, and CHANGELOG.md`);
