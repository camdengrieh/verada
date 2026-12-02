#!/bin/bash
# Gate counts behind docs/design/noir-voting-scheme.md: per-step cost of each bench package
# (N = 1 vs N = 17) and the tally circuit per batch size. Restores every global afterwards.
# Usage: circuits/voting/scripts/bench-gates.sh   (needs nargo and bb on PATH or in ~/.nargo, ~/.bb)
set -euo pipefail
cd "$(dirname "$0")/.."
NARGO=${NARGO:-$HOME/.nargo/bin/nargo}
BB=${BB:-$HOME/.bb/bb}

size() { "$BB" gates -b "target/$1.json" 2>/dev/null | tr -d '\n ' | sed -E 's/.*"circuit_size":([0-9]+).*/\1/'; }
setg() { sed -i '' -E "s/^global $2: ([a-z0-9]+) = [a-z0-9]+;/global $2: \1 = $3;/" "$1"; }

for pkg in chain_poseidon2 chain_keccak chain_sha256 msm; do
  f=bench/$pkg/src/main.nr
  setg "$f" N 1; "$NARGO" compile --package "$pkg" >/dev/null; a=$(size "$pkg")
  setg "$f" N 17; "$NARGO" compile --package "$pkg" >/dev/null; b=$(size "$pkg")
  setg "$f" N 1
  echo "$pkg: N=1 $a, N=17 $b, per step $(( (b - a) / 16 ))"
done
f=bench/msm/src/main.nr
setg "$f" FIXED_ONLY true
setg "$f" N 1; "$NARGO" compile --package msm >/dev/null; a=$(size msm)
setg "$f" N 17; "$NARGO" compile --package msm >/dev/null; b=$(size msm)
setg "$f" N 1; setg "$f" FIXED_ONLY false
echo "msm fixed-base only: per step $(( (b - a) / 16 ))"

for b in ${TALLY_BATCHES:-1 8 32 64 128}; do
  setg tally/src/main.nr B "$b"; "$NARGO" compile --package tally >/dev/null
  echo "tally B=$b: $(size tally)"
done
setg tally/src/main.nr B 32; "$NARGO" compile --package tally >/dev/null
for pkg in ballot ballot_elgamal; do
  "$NARGO" compile --package "$pkg" >/dev/null && echo "$pkg: $(size "$pkg")"
done
