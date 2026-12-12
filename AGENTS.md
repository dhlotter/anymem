# Repository Guidelines (`AGENTS.md`)

This document describes the local CI checks, version parity rules, release PR workflow, and artifact verification commands for `dhlotter/anymem`.

## Local CI Checks

Run these commands from the repository root before opening or updating a pull request:

```bash
# 1. Worker unit and contract tests (includes version & manifest parity check)
npm --prefix worker test

# 2. Client, adapter, hook, migration, and shell script tests
python3 client/tests/run_all.py

# 3. Shipped-files hygiene and secret-shape checks
node scripts/check-shipped-files.mjs --self-test
node scripts/check-shipped-files.mjs

# 4. Secret scan (if gitleaks is installed locally)
gitleaks detect --config .gitleaks.toml --no-banner
```

## Manifest & Version Parity

Every release keeps the following files at the exact same semantic version:

- `.release-please-manifest.json` (`"."`)
- `worker/package.json` (`version`)
- `worker/version.js` (`export const VERSION = "..."; // x-release-please-version`)
- `.claude-plugin/plugin.json` (`version`)
- `.codex-plugin/plugin.json` (`version`)
- `gemini-extension.json` (`version`)
- `worker/README.md` (line 5 `Version <X.Y.Z> ... <!-- x-release-please-version -->`)
- `worker/ARCHITECTURE.md` (line 3 `Version <X.Y.Z>. ... <!-- x-release-please-version -->`)

`worker/test/routes.test.js` enforces that `worker/version.js`, all five manifests, and both Worker docs stay in sync. Run just that test file with:

```bash
node --test worker/test/routes.test.js
```

Keep the `x-release-please-version` inline markers in `worker/version.js`, `worker/README.md`, and `worker/ARCHITECTURE.md` intact so Release Please can update them atomically.

## Release PR Workflow & Conventional Commits

Releases are automated by `.github/workflows/release-please.yml` using `googleapis/release-please-action`, `release-please-config.json`, and `.release-please-manifest.json`.

- **Do not** manually bump version manifests or push `v*` git tags.
- Use [Conventional Commits](https://www.conventionalcommits.org/) on `main` so Release Please computes the next semantic version and updates `CHANGELOG.md` without rewriting earlier history:
  - `fix: ...` -> patch bump (`x.y.Z`)
  - `feat: ...` -> minor bump (`x.Y.0`)
  - `feat!: ...` or a `BREAKING CHANGE:` footer -> major bump (`X.0.0`)
  - To request an explicit version when needed, include a `Release-As: X.Y.Z` footer in a commit message on `main`.
- Merging releasable commits to `main` opens or updates a rolling Release Please pull request that bumps all manifests, `worker/version.js`, `worker/README.md`, `worker/ARCHITECTURE.md`, and `CHANGELOG.md` together.
- Merging that release pull request automatically:
  1. Creates the `v<version>` git tag and GitHub Release.
  2. Runs a read-only `verify` job (`npm --prefix worker test`, `python client/tests/run_all.py`, `node scripts/check-shipped-files.mjs`) and packages `anymem-<version>.tar.gz` plus `SHA256SUMS.txt`.
  3. Runs a `publish` job with `id-token: write` and `attestations: write` to generate SLSA build provenance via `actions/attest-build-provenance` and upload both assets to the GitHub Release.

## Checksum & Provenance Verification

Every GitHub Release attaches `anymem-<version>.tar.gz` and `SHA256SUMS.txt` along with GitHub build provenance attestations.

### Verify SHA-256 checksums locally

```bash
# Linux
sha256sum -c SHA256SUMS.txt

# macOS
shasum -a 256 -c SHA256SUMS.txt
```

### Verify SLSA build provenance with GitHub CLI

```bash
gh attestation verify anymem-<version>.tar.gz --repo dhlotter/anymem
gh attestation verify SHA256SUMS.txt --repo dhlotter/anymem
```

`scripts/bootstrap.sh` performs SHA-256 verification before extracting any release archive and automatically runs `gh attestation verify` when `gh` is available on `PATH`. Set `ANYMEM_REF=<tag|branch|commit>` to opt into a git development checkout instead of a verified release archive.
