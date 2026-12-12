#!/usr/bin/env bash
# One command for a machine that does not have Anymem yet. It gets the code and runs the init script.
#   bash scripts/bootstrap.sh                 from a clone you already have
#   curl -fsSL <raw url of this file, pinned to a release tag> | bash  from nothing
# From nothing, it downloads the latest GitHub Release archive and SHA256SUMS.txt, verifies the SHA-256 digest before extracting,
# and runs `gh attestation verify` when `gh` is installed. Set ANYMEM_REF to check out a specific tag, branch, or commit via git
# (for example ANYMEM_REF=main or ANYMEM_REF=v2.4.0).
# Needs python3 (3.9 or newer), curl, tar, and sha256sum or shasum (plus git only when ANYMEM_REF is set). No Node.js and no Wrangler.
# A new store needs a Cloudflare API token, setup.py --scopes prints the permissions, and CLOUDFLARE_API_TOKEN (or a hidden prompt)
# supplies it. The token is never written to disk.
# Extra arguments go to init.py, for example --create --yes --name anymem --plan paid.
# Safe to rerun. It updates the installation and init skips what is done.
set -euo pipefail

REPO="${ANYMEM_REPO:-https://github.com/dhlotter/anymem.git}"
REPO_SLUG="${ANYMEM_REPO_SLUG:-dhlotter/anymem}"
RELEASE_BASE="${ANYMEM_RELEASE_BASE_URL:-https://github.com/${REPO_SLUG}/releases/latest/download}"
DEST="${ANYMEM_HOME_DIR:-$HOME/.local/share/anymem}"

command -v python3 >/dev/null || { echo "Python 3.9 or newer is needed (python3 was not found)." >&2; exit 1; }
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' || { echo "Python 3.9 or newer is needed." >&2; exit 1; }

here="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [ -n "$here" ] && [ -f "$here/../skills/anymem/scripts/init.py" ]; then
  ROOT="$(cd "$here/.." && pwd)"            # run from a clone
elif [ -n "${ANYMEM_REF:-}" ]; then
  command -v git >/dev/null || { echo "git is needed to check out ANYMEM_REF ($ANYMEM_REF) (git was not found)." >&2; exit 1; }
  if [ -d "$DEST/.git" ]; then
    git -C "$DEST" fetch --tags --quiet origin || echo "Could not fetch $REPO (offline). Using the copy that is there." >&2
  else
    rm -rf "$DEST"
    git clone "$REPO" "$DEST"
  fi
  REF="$ANYMEM_REF"
  # a branch name means the remote branch as just fetched, not a local copy that may be as old as the first clone
  TARGET="$REF"
  git -C "$DEST" rev-parse --verify --quiet "origin/$REF^{commit}" >/dev/null && TARGET="origin/$REF"
  git -C "$DEST" checkout --quiet --detach "$TARGET" || { echo "Could not check out $REF in $DEST. Fix it or set ANYMEM_REF to another tag." >&2; exit 1; }
  ROOT="$DEST"
else
  command -v curl >/dev/null || { echo "curl is needed to download the Anymem release (curl was not found)." >&2; exit 1; }
  command -v tar >/dev/null || { echo "tar is needed to extract the Anymem release (tar was not found)." >&2; exit 1; }
  if command -v sha256sum >/dev/null 2>&1; then
    SHA_TOOL="sha256sum"
  elif command -v shasum >/dev/null 2>&1; then
    SHA_TOOL="shasum"
  else
    echo "sha256sum or shasum is needed to verify the release checksum." >&2
    exit 1
  fi

  TMP_WORK="$(mktemp -d)"
  STAGE=""
  cleanup() {
    rm -rf "$TMP_WORK"
    if [ -n "$STAGE" ]; then rm -rf "$STAGE"; fi
  }
  trap cleanup EXIT

  curl -fsSL "${RELEASE_BASE}/SHA256SUMS.txt" -o "$TMP_WORK/SHA256SUMS.txt" || {
    echo "Could not download SHA256SUMS.txt from ${RELEASE_BASE}." >&2
    exit 1
  }

  EXPECTED_SHA=""
  ARCHIVE_NAME=""
  while read -r sha file _rest; do
    [ -n "${sha:-}" ] || continue
    case "$file" in
      anymem-*.tar.gz)
        EXPECTED_SHA="$sha"
        ARCHIVE_NAME="$file"
        break
        ;;
    esac
  done < "$TMP_WORK/SHA256SUMS.txt"

  if [[ ! "$EXPECTED_SHA" =~ ^[0-9a-fA-F]{64}$ ]] || [[ ! "$ARCHIVE_NAME" =~ ^anymem-[0-9]+\.[0-9]+\.[0-9]+\.tar\.gz$ ]]; then
    echo "Invalid or missing release entry in SHA256SUMS.txt." >&2
    exit 1
  fi

  curl -fsSL "${RELEASE_BASE}/${ARCHIVE_NAME}" -o "$TMP_WORK/${ARCHIVE_NAME}" || {
    echo "Could not download ${ARCHIVE_NAME} from ${RELEASE_BASE}." >&2
    exit 1
  }

  printf '%s  %s\n' "$EXPECTED_SHA" "$ARCHIVE_NAME" > "$TMP_WORK/expected.sha256"
  if [ "$SHA_TOOL" = "sha256sum" ]; then
    (cd "$TMP_WORK" && sha256sum -c expected.sha256 >/dev/null) || {
      echo "SHA-256 verification failed for ${ARCHIVE_NAME}. Aborting." >&2
      exit 1
    }
  else
    (cd "$TMP_WORK" && shasum -a 256 -c expected.sha256 >/dev/null) || {
      echo "SHA-256 verification failed for ${ARCHIVE_NAME}. Aborting." >&2
      exit 1
    }
  fi

  if command -v gh >/dev/null 2>&1; then
    if gh attestation --help >/dev/null 2>&1; then
      gh attestation verify "$TMP_WORK/${ARCHIVE_NAME}" --repo "$REPO_SLUG" || {
        echo "Provenance attestation verification failed for ${ARCHIVE_NAME}. Aborting." >&2
        exit 1
      }
    else
      echo "Note: installed gh CLI does not support 'gh attestation verify'; skipping provenance check." >&2
    fi
  fi

  mkdir -p "$(dirname "$DEST")"
  STAGE="$(mktemp -d "${DEST}.tmp.XXXXXX")"
  tar -xzf "$TMP_WORK/${ARCHIVE_NAME}" --strip-components=1 -C "$STAGE"
  rm -rf "$DEST"
  mv "$STAGE" "$DEST"
  STAGE=""
  rm -rf "$TMP_WORK"
  trap - EXIT
  ROOT="$DEST"
fi

exec python3 "$ROOT/skills/anymem/scripts/init.py" "$@"
