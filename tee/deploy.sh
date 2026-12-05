#!/usr/bin/env bash
# Builds the enclave workload with Nix and publishes it as an Aleph V-PROGRAM.
# Runs on the deploy host (Nix with flakes, `aleph` CLI with a funded signing account).
# Usage: tee/deploy.sh <name>
set -euo pipefail

if [ $# -ne 1 ] || [ -z "$1" ]; then
  echo "usage: $0 <v-program name>" >&2
  exit 2
fi
NAME=$1

# veritysetup, used by `aleph vprogram create`, lives in sbin on Debian.
export PATH=$PATH:/usr/sbin:/sbin

TEE_DIR=$(cd "$(dirname "$0")" && pwd)
ROOT=$(dirname "$TEE_DIR")
CRN=685ad7a7c344

owner=$(sed -n 's/^ALEPH_CREDITS_OWNER=//p' "$TEE_DIR/beta.env")
if ! [[ "$owner" =~ ^0x[0-9a-fA-F]{40}$ ]]; then
  echo "ALEPH_CREDITS_OWNER in tee/beta.env must be a 0x-prefixed address; fill it before deploying" >&2
  exit 1
fi
# Transfers from these addresses are booked as funding; when empty they would count as revenue.
funders=$(sed -n 's/^OWNER_ADDRESSES=//p' "$TEE_DIR/beta.env")
if [ -z "${funders// /}" ]; then
  echo "OWNER_ADDRESSES in tee/beta.env is empty; list the funding addresses before deploying" >&2
  exit 1
fi
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

FLAKE="$TEE_DIR"
JQ="$(nix build "$FLAKE#jq^bin" --no-link --print-out-paths)/bin/jq"

# The V-PROGRAM's sender pays for it and is the account the enclave buys credits for:
# the CLI's active account must be ALEPH_CREDITS_OWNER (create runs without --account).
active=$(aleph account show --json | "$JQ" -r '.address // empty')
if [ "$(lower "$active")" != "$(lower "$owner")" ]; then
  echo "the aleph CLI's active account is ${active:-unknown}, not ALEPH_CREDITS_OWNER $owner;" >&2
  echo "switch the active account (aleph account) or fix tee/beta.env" >&2
  exit 1
fi

# The published measurement must be reproducible from a public commit: build only from a git
# checkout whose build inputs (the flake's source fileset and tee/) are committed.
if ! git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "$ROOT is not a git checkout; deploy from a clone of the commit to publish" >&2
  exit 1
fi
dirty=$(git -C "$ROOT" status --porcelain -- \
  package.json pnpm-lock.yaml pnpm-workspace.yaml web/package.json scripts/build.mjs src tee)
if [ -n "$dirty" ]; then
  echo "uncommitted changes in build inputs; commit them first:" >&2
  echo "$dirty" >&2
  exit 1
fi
COMMIT=$(git -C "$ROOT" rev-parse HEAD)

nix build "$FLAKE#workload" -o "$TEE_DIR/result-workload" -L
IMAGE=$(readlink -f "$TEE_DIR/result-workload")
IMAGE_SHA=$(sha256sum "$IMAGE" | cut -d' ' -f1)
echo "commit: $COMMIT"
echo "image: $IMAGE"
echo "image sha256: $IMAGE_SHA"

OUT_DIR="$TEE_DIR/deployments"
mkdir -p "$OUT_DIR"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
printf 'commit=%s\nimage_sha256=%s\n' "$COMMIT" "$IMAGE_SHA" > "$OUT_DIR/$stamp-source.txt"

aleph vprogram create "$NAME" \
  --workload "$IMAGE" \
  --vcpus 2 \
  --memory 4096 \
  --crn "$CRN" \
  --wait 1200 \
  --json | tee "$OUT_DIR/$stamp-create.json"

HASH=$("$JQ" -r 'first(.. | objects | .item_hash? // empty)' "$OUT_DIR/$stamp-create.json")
if [ -z "$HASH" ]; then
  echo "no item_hash in the create output; see $OUT_DIR/$stamp-create.json" >&2
  exit 1
fi

aleph vprogram show "$HASH" --json > "$OUT_DIR/$stamp-show.json"

echo
echo "item hash:         $HASH"
echo "attested endpoint: $("$JQ" -r 'first(.. | objects | .attested_endpoint? // empty) // "not placed yet"' "$OUT_DIR/$stamp-show.json")"
echo "measurements:"
"$JQ" -r '.. | objects | select(.vcpu_type? and .registers.launch?) | "  \(.vcpu_type): \(.registers.launch)"' "$OUT_DIR/$stamp-show.json"
echo "commit:            $COMMIT"
echo "image sha256:      $IMAGE_SHA"
echo "full output: $OUT_DIR/$stamp-source.txt, $OUT_DIR/$stamp-create.json, $OUT_DIR/$stamp-show.json"

sender=$("$JQ" -r 'first(.. | objects | .sender? | strings) // first(.. | objects | .address? | strings) // empty' \
  "$OUT_DIR/$stamp-show.json" "$OUT_DIR/$stamp-create.json" | head -n1)
if [ "$(lower "$sender")" != "$(lower "$owner")" ]; then
  echo >&2
  echo "ERROR: V-PROGRAM $HASH was published by ${sender:-an unknown sender}, not ALEPH_CREDITS_OWNER $owner." >&2
  echo "The enclave would buy credits for an account that does not pay for it." >&2
  echo "Delete this V-PROGRAM with the aleph CLI before funding or announcing it." >&2
  exit 1
fi
echo "owner check:       sender $sender = ALEPH_CREDITS_OWNER"
