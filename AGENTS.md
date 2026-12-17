# AGENTS.md

Guidelines and local verification commands for contributors and coding agents working on Anymem.

## Architecture overview

- `worker/`: Cloudflare Worker (plain ES modules, zero dependencies, no build step).
- `client/`, `hooks/`, `setup/`, `skills/`, `adapters/`: Python 3.9+ standard-library client, hooks, setup, and harness adapters.
- `scripts/`: Release parity, shipped-file checks, plugin upgrades, and `bootstrap.sh`.
- All five version manifests (`worker/version.js`, `worker/package.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `gemini-extension.json`), `worker/README.md`, `worker/ARCHITECTURE.md`, and `CHANGELOG.md` must stay in lockstep.

## Local test and guardrail commands

Run these before opening a pull request or tagging a release:

### 1. Worker tests (includes manifest parity across all five manifests)

```bash
npm --prefix worker test
```

### 2. Client, hook, adapter, and shell script tests

```bash
python3 client/tests/run_all.py
```

### 3. Shipped-files privacy and secret scan

```bash
node scripts/check-shipped-files.mjs --self-test
node scripts/check-shipped-files.mjs
```

### 4. Release tag-to-manifest and CHANGELOG parity check

```bash
node scripts/check-release-parity.mjs --self-test
node scripts/check-release-parity.mjs
```

To verify against a specific release tag (e.g. before pushing `v2.4.0`):

```bash
RELEASE_TAG=v2.4.0 node scripts/check-release-parity.mjs
```

## Release artifact, checksum, and provenance verification

### Build deterministic tarball and SHA-256 checksums locally

```bash
VERSION="$(node --input-type=module -e 'import { VERSION } from "./worker/version.js"; console.log(VERSION);')"
mkdir -p dist
git archive --format=tar --prefix="anymem-${VERSION}/" HEAD | gzip -n > "dist/anymem-${VERSION}.tar.gz"
(cd dist && sha256sum "anymem-${VERSION}.tar.gz" > SHA256SUMS.txt)
```

### Verify SHA-256 checksums

Linux:

```bash
sha256sum -c SHA256SUMS.txt
```

macOS:

```bash
shasum -a 256 -c SHA256SUMS.txt
```

### Verify SLSA build provenance attestations

Requires GitHub CLI (`gh` >= 2.49):

```bash
gh attestation verify "anymem-${VERSION}.tar.gz" --repo dhlotter/anymem
gh attestation verify SHA256SUMS.txt --repo dhlotter/anymem
```

## Release workflow guardrails

- `.github/workflows/release.yml` runs on `v*` tag pushes and `workflow_dispatch` (dry-run).
- Keep workflow-level permissions at `contents: read` and grant `contents: write`, `id-token: write`, and `attestations: write` only to the `publish` job.
- Pin every third-party GitHub Action to a full 40-character commit SHA.
- Preserve existing hand-written prose in `CHANGELOG.md` and do not weaken `.github/workflows/test.yml`, `.github/workflows/package.yml`, or `.github/workflows/secrets.yml`.
