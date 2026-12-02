#!/bin/zsh
# Build the Varada site for one chain's deployment record from a clean worktree at a known commit,
# upload it to Swarm through the local Bee node and point the site feed at it. No chain transaction:
# the ENS contenthash of varada.eth (Ethereum L1, for every chain's site) already points at the feed
# manifest.
#
#   pnpm --filter @varada/publish release -- --dry-run                 # Base (default): build only
#   INDEXER_URLS=https://... PUBLISHER_URL=https://... pnpm --filter @varada/publish release
#   pnpm --filter @varada/publish release -- --chain 1                 # the Ethereum (Zama) site
#
# Options:
#   --chain <8453|1>        deployment record contracts/deployments/<chain>.json (default 8453, Base)
#   --deployments <path>    explicit record instead (must be inside the release worktree's commit, or
#                           any path with --dry-run)
#   --commit <rev>          commit to build (default HEAD of this checkout). Uncommitted edits of the
#                           checkout are never part of a release: the build runs in a detached worktree.
#   --dry-run               build, write config.json and validate, then stop: no Bee, no feed key, no upload
#   --keep-worktree         keep the release worktree after a real release (a dry run always keeps it)
#
# Env: INDEXER_URLS (required for a release; comma-separated https URLs of THIS chain's indexer),
# or NO_INDEXER=1 instead (a site that reads the chain directly; no indexer views), SITE_NOTICE (banner text
# above the header, e.g. a migration notice; 300 characters at most),
# PUBLISHER_URL, SWARM_GATEWAY_URL, REPORTS_PACK_REF, ANON_RPC_NETWORK (default nym), PRIVATE_RPC_URLS
# (default per chain), WALLETCONNECT_PROJECT_ID, ZAMA_RELAYER_URL (chain 1 only; refused on Base),
# RELEASE_WORKTREE_DIR (default $TMPDIR/varada-release-<commit>), BEE_URL (default
# http://localhost:1633), BEE_POSTAGE_BATCH_ID (the site batch), SITE_FEED_KEY_FILE (default
# ~/.varada/site-feed.key; the key signs feed chunks only), SITE_FEED_MANIFEST (expected feed
# manifest, for the final check), SITE_FEED_OWNER, RETRIEVABLE_TIMEOUT_SECONDS (default 900).
set -euo pipefail

CHAIN=8453
DEP_ARG=""
COMMIT_ARG=${RELEASE_COMMIT:-HEAD}
DRY_RUN=0
KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --chain) CHAIN=$2; shift 2 ;;
    --deployments) DEP_ARG=$2; shift 2 ;;
    --commit) COMMIT_ARG=$2; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --keep-worktree) KEEP=1; shift ;;
    --) shift ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "error: unknown option $1"; exit 2 ;;
  esac
done
case "$CHAIN" in 1|8453) ;; *) echo "error: --chain must be 1 (Ethereum) or 8453 (Base)"; exit 2 ;; esac

SRC=$(cd "$(dirname "$0")" && git rev-parse --show-toplevel)
COMMIT=$(git -C "$SRC" rev-parse --verify "${COMMIT_ARG}^{commit}")
SHORT=${COMMIT[1,12]}
WT=${RELEASE_WORKTREE_DIR:-${TMPDIR:-/tmp}/varada-release-$SHORT}
WT=${WT%/}

export BEE_URL=${BEE_URL:-http://localhost:1633}
export BEE_POSTAGE_BATCH_ID=${BEE_POSTAGE_BATCH_ID:-788bfea6fc1f92aa025366e1e00585cfa61727b4d71c06016a23f17569f32911}
KEY=${SITE_FEED_KEY_FILE:-$HOME/.varada/site-feed.key}
EXPECTED_MANIFEST=${SITE_FEED_MANIFEST:-1e617ecfc4c3ed0fcb0bd6338576124e0971793fd4f0962480d33f80edbdd5bf}
FEED_OWNER=${SITE_FEED_OWNER:-0xe896ecbefb0ef3592ecb6b970634ff32b671f4cd}

echo "== release: chain $CHAIN, commit $COMMIT$([ $DRY_RUN = 1 ] && echo ' (dry run)') =="

# Fail fast on the upload prerequisites before spending minutes on a build.
if [ $DRY_RUN = 0 ]; then
  [ -n "${INDEXER_URLS:-}" ] || [ "${NO_INDEXER:-}" = 1 ] || { echo "error: INDEXER_URLS is required for a release (this chain's indexer), or NO_INDEXER=1"; exit 1; }
  [ -s "$KEY" ] || { echo "error: feed key $KEY missing"; exit 1; }
  curl -sf --max-time 10 "$BEE_URL/readiness" | grep -q '"status":"ready"' || { echo "error: Bee node at $BEE_URL is not ready (docker start bee)"; exit 1; }
  curl -sf --max-time 10 "$BEE_URL/stamps/$BEE_POSTAGE_BATCH_ID" | grep -q '"usable":true' || { echo "error: postage batch not usable"; exit 1; }
fi
# Every indexer must serve this chain (the mainnet indexer's URL in a Base release would show Ethereum data).
if [ -n "${INDEXER_URLS:-}" ]; then
  for u in ${(s:,:)INDEXER_URLS}; do
    got=$(curl -sf --max-time 15 "${u%/}/api/chain" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).chainId)}catch{console.log("none")}})')
    [ "$got" = "$CHAIN" ] || { echo "error: indexer $u serves chain ${got:-none} at /api/chain, not $CHAIN"; exit 1; }
  done
fi

# A clean, detached worktree at the commit: reuse it only if it is exactly that commit and unmodified.
if [ -d "$WT" ]; then
  [ "$(git -C "$WT" rev-parse HEAD 2>/dev/null)" = "$COMMIT" ] || { echo "error: $WT exists at another commit; remove it (git worktree remove --force $WT) or set RELEASE_WORKTREE_DIR"; exit 1; }
  # out/ and node_modules are build products, ignored by git; anything else dirty is refused.
  [ -z "$(git -C "$WT" status --porcelain)" ] || { echo "error: $WT has local changes; a release builds only committed code"; git -C "$WT" status --short | head; exit 1; }
  echo "reusing clean worktree $WT"
else
  git -C "$SRC" worktree add -q --detach "$WT" "$COMMIT" >/dev/null
  echo "worktree $WT"
fi
cleanup() {
  if [ $DRY_RUN = 0 ] && [ $KEEP = 0 ]; then git -C "$SRC" worktree remove --force "$WT" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

cd "$WT"
DEP=${DEP_ARG:-$WT/contracts/deployments/$CHAIN.json}
[ -f "$DEP" ] || { echo "error: $DEP not found at $SHORT (contracts not deployed on chain $CHAIN at this commit?)"; exit 1; }
if [ $DRY_RUN = 0 ] && [[ "${DEP:A}" != "${WT:A}/"* ]]; then
  echo "error: a release reads its deployment record from the release commit; $DEP is outside $WT"; exit 1
fi
REC_CHAIN=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1])).get('chainId',''))" "$DEP")
[ "$REC_CHAIN" = "$CHAIN" ] || { echo "error: $DEP is for chain '$REC_CHAIN', not $CHAIN"; exit 1; }

echo "== install =="
pnpm install --frozen-lockfile --prefer-offline >/dev/null

echo "== config ($DEP) =="
CONFIG_JSON=$(mktemp -t varada-config).json
DRY_FLAG=()
[ $DRY_RUN = 1 ] && DRY_FLAG=(--dry-run)
ENV_LINES=$(node packages/publish/bin/varada-publish.mjs release-config --deployments "$DEP" --out "$CONFIG_JSON" "${DRY_FLAG[@]}")
eval "$ENV_LINES"
env | grep '^NEXT_PUBLIC_' | grep -v WALLETCONNECT | sort
echo "voting scheme: $RELEASE_VOTING_SCHEME"

echo "== build =="
node packages/publish/bin/varada-publish.mjs build | tail -3
# The runtime config.json overrides the build env in the browser: replace the repository's
# development copy (localhost URLs) with the one made from the record.
cp "$CONFIG_JSON" apps/web/out/config.json
node packages/publish/bin/varada-publish.mjs validate | tail -1
[ -z "$(git status --porcelain)" ] || { echo "error: the build modified tracked files:"; git status --short | head; exit 1; }
echo "config.json:"; cat apps/web/out/config.json

if [ $DRY_RUN = 1 ]; then
  echo "dry run: built $WT/apps/web/out at $COMMIT for chain $CHAIN; nothing uploaded, feed unchanged."
  echo "remove the worktree with: git -C $SRC worktree remove --force $WT"
  exit 0
fi

echo "== upload =="
REF=$(node packages/publish/bin/varada-publish.mjs upload --execute --pin --index-document index.html --error-document 404.html | sed -n 's/^swarm reference: //p')
[ ${#REF} -eq 64 ] || { echo "error: upload did not return a reference"; exit 1; }
echo "release reference: $REF (commit $COMMIT, chain $CHAIN)"

# Move the feed only once the release is retrievable from the network, never while the node is still
# pushing (a feed pointed at unpushed content serves 404 on eth.limo).
echo "== retrievable =="
deadline=$(( $(date +%s) + ${RETRIEVABLE_TIMEOUT_SECONDS:-900} ))
until curl -sf --max-time 60 "$BEE_URL/stewardship/$REF" | grep -q '"isRetrievable":true'; do
  [ $(date +%s) -lt $deadline ] || { echo "error: $REF is not retrievable yet; the feed was NOT moved. Re-check with: curl $BEE_URL/stewardship/$REF"; exit 1; }
  sleep 20
done
echo "retrievable"

echo "== feed-update =="
SITE_FEED_PRIVATE_KEY="$(tr -d '\n ' < "$KEY")" node packages/publish/bin/varada-publish.mjs feed-update --ref "$REF" --execute | grep -v -i private
node packages/publish/bin/varada-publish.mjs feed-read --owner "$FEED_OWNER" | sed -n 's/^reference: *//p' | grep -q "$REF" && echo "feed now points at $REF"

echo "== check =="
curl -s -o /dev/null -w "local node via feed manifest: HTTP %{http_code}\n" --max-time 60 "$BEE_URL/bzz/$EXPECTED_MANIFEST/"
echo "done. SITE_SWARM_REF stays 0x$EXPECTED_MANIFEST; no chain transaction needed."
