#!/usr/bin/env bash
# One command for a machine that does not have Anymem yet. It gets the code and runs the init script.
#   bash scripts/bootstrap.sh                 from a clone you already have
#   curl -fsSL <raw url of this file, pinned to a release tag> | bash  from nothing
# From nothing, this downloads the latest GitHub Release tarball (anymem-<version>.tar.gz) and SHA256SUMS.txt,
# verifies the SHA-256 digest before extraction, and runs `gh attestation verify` when `gh` is available.
# Set ANYMEM_REF (such as v2.4.0, a commit, or main) to use a git development checkout instead.
# Needs python3 (3.9 or newer), curl, tar, and sha256sum (or shasum); optional gh for provenance verification;
# git is only needed when ANYMEM_REF is set. No Node.js and no Wrangler.
# A new store needs a Cloudflare API token, setup.py --scopes prints the permissions, and CLOUDFLARE_API_TOKEN
# (or a hidden prompt) supplies it. The token is never written to disk.
# Extra arguments go to init.py, for example --create --yes --name anymem --plan paid.
# Safe to rerun. It updates the install and init skips what is done.
set -euo pipefail

REPO="${ANYMEM_REPO:-https://github.com/dhlotter/anymem.git}"
GITHUB_REPO="${ANYMEM_GITHUB_REPO:-dhlotter/anymem}"
RELEASE_API_URL="${ANYMEM_RELEASE_API_URL:-https://api.github.com/repos/${GITHUB_REPO}/releases/latest}"
DEST="${ANYMEM_HOME_DIR:-$HOME/.local/share/anymem}"

command -v python3 >/dev/null || { echo "Python 3.9 or newer is needed (python3 was not found)." >&2; exit 1; }
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' || { echo "Python 3.9 or newer is needed." >&2; exit 1; }

verify_sha256() {
  local work_dir="$1"
  local archive_name="$2"
  local expected actual
  expected="$(python3 - "$work_dir/SHA256SUMS.txt" "$archive_name" <<'PY'
import re
import sys

sums_path, target = sys.argv[1], sys.argv[2]
with open(sums_path, encoding="utf-8") as fh:
    for raw in fh:
        line = raw.strip()
        if not line:
            continue
        m = re.match(r"^([0-9a-fA-F]{64})\s+\*?(.+)$", line)
        if m and m.group(2) == target:
            print(m.group(1).lower())
            sys.exit(0)
sys.exit(1)
PY
)" || { echo "No SHA-256 entry for $archive_name in SHA256SUMS.txt." >&2; return 1; }

  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$work_dir/$archive_name" | awk '{print tolower($1)}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$work_dir/$archive_name" | awk '{print tolower($1)}')"
  else
    echo "sha256sum or shasum is needed to verify the release archive." >&2
    return 1
  fi

  if [ "$actual" != "$expected" ]; then
    echo "SHA-256 verification failed for $archive_name (expected $expected, got $actual)." >&2
    return 1
  fi
}

here="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [ -n "$here" ] && [ -f "$here/../skills/anymem/scripts/init.py" ]; then
  ROOT="$(cd "$here/.." && pwd)"            # run from a clone
elif [ -n "${ANYMEM_REF:-}" ]; then
  command -v git >/dev/null || { echo "git is needed when ANYMEM_REF is set (git was not found)." >&2; exit 1; }
  if [ -d "$DEST/.git" ]; then
    git -C "$DEST" fetch --tags --quiet origin || echo "Could not fetch $REPO (offline). Using the copy that is there." >&2
  else
    if [ -e "$DEST" ]; then
      rm -rf "$DEST"
    fi
    git clone "$REPO" "$DEST"
  fi
  REF="$ANYMEM_REF"
  # a branch name means the remote branch as just fetched, not a local copy that may be as old as the first clone
  TARGET="$REF"
  git -C "$DEST" rev-parse --verify --quiet "origin/$REF^{commit}" >/dev/null && TARGET="origin/$REF"
  git -C "$DEST" checkout --quiet --detach "$TARGET" || { echo "Could not check out $REF in $DEST. Fix it or set ANYMEM_REF to another tag." >&2; exit 1; }
  ROOT="$DEST"
else
  command -v curl >/dev/null || { echo "curl is needed to download the latest Anymem release (curl was not found)." >&2; exit 1; }
  command -v tar >/dev/null || { echo "tar is needed to extract the Anymem release archive (tar was not found)." >&2; exit 1; }
  if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
    echo "sha256sum or shasum is needed to verify the release archive." >&2
    exit 1
  fi

  WORK_DIR="$(mktemp -d)"
  trap 'rm -rf "$WORK_DIR"' EXIT

  curl -fsSL -H "Accept: application/vnd.github+json" -o "$WORK_DIR/release.json" "$RELEASE_API_URL" || {
    echo "Could not fetch latest release metadata from $RELEASE_API_URL. Set ANYMEM_REF for a git checkout." >&2
    exit 1
  }

  ASSET_INFO="$(python3 - "$WORK_DIR/release.json" <<'PY'
import json
import re
import sys

with open(sys.argv[1], encoding="utf-8") as fh:
    data = json.load(fh)

assets = data.get("assets") or []
sums_url = ""
archive_name = ""
archive_url = ""
for asset in assets:
    name = asset.get("name") or ""
    url = asset.get("browser_download_url") or ""
    if name == "SHA256SUMS.txt" and url:
        sums_url = url
    elif re.match(r"^anymem-[0-9A-Za-z._-]+\.tar\.gz$", name) and url and not archive_url:
        archive_name = name
        archive_url = url

if not sums_url or not archive_name or not archive_url:
    sys.exit(1)

print(archive_name)
print(archive_url)
print(sums_url)
PY
)" || {
    echo "Latest GitHub Release is missing an anymem-*.tar.gz archive or SHA256SUMS.txt. Set ANYMEM_REF for a git checkout." >&2
    exit 1
  }

  ARCHIVE_NAME="$(printf '%s\n' "$ASSET_INFO" | sed -n '1p')"
  ARCHIVE_URL="$(printf '%s\n' "$ASSET_INFO" | sed -n '2p')"
  SUMS_URL="$(printf '%s\n' "$ASSET_INFO" | sed -n '3p')"

  curl -fsSL -o "$WORK_DIR/SHA256SUMS.txt" "$SUMS_URL" || { echo "Could not download SHA256SUMS.txt." >&2; exit 1; }
  curl -fsSL -o "$WORK_DIR/$ARCHIVE_NAME" "$ARCHIVE_URL" || { echo "Could not download $ARCHIVE_NAME." >&2; exit 1; }

  verify_sha256 "$WORK_DIR" "$ARCHIVE_NAME"

  if command -v gh >/dev/null 2>&1; then
    gh attestation verify "$WORK_DIR/$ARCHIVE_NAME" --repo "$GITHUB_REPO" || {
      echo "Provenance attestation verification failed for $ARCHIVE_NAME." >&2
      exit 1
    }
  else
    echo "gh not found; skipping provenance attestation verification (SHA-256 verified)." >&2
  fi

  mkdir -p "$WORK_DIR/extracted"
  tar -xzf "$WORK_DIR/$ARCHIVE_NAME" -C "$WORK_DIR/extracted" --strip-components=1
  [ -f "$WORK_DIR/extracted/skills/anymem/scripts/init.py" ] || {
    echo "Release archive $ARCHIVE_NAME does not contain skills/anymem/scripts/init.py." >&2
    exit 1
  }

  mkdir -p "$(dirname "$DEST")"
  rm -rf "$DEST"
  mv "$WORK_DIR/extracted" "$DEST"
  rm -rf "$WORK_DIR"
  trap - EXIT
  ROOT="$DEST"
fi

exec python3 "$ROOT/skills/anymem/scripts/init.py" "$@"
