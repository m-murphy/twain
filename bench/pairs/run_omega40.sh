#!/usr/bin/env bash
# OMEGA_A 1e-40 without a catalog, on the existing pair mixtures: shared (pseudo-pooling) and isolated.
set -uo pipefail
B=~/data/mad4hatter_bench; D=$B/pairs
isolated() { # <outdir> <pool> <omega> <store> <samples...>
  local out=$1 pool=$2 omega=$3 store=$4; shift 4
  printf '%s\n' "$@" | CORES=2 xargs -P 5 -I{} $B/run_mix_config.sh $out/each/{} $pool $omega $store {}
  head -1 $(ls $out/each/*/allele_data.txt | head -1) > $out/allele_data.txt
  for x in "$@"; do [ -f $out/each/$x/allele_data.txt ] && tail -n +2 $out/each/$x/allele_data.txt >> $out/allele_data.txt || echo "  $(basename $out)/$x: no output"; done
}
for pair in $(cut -f1 $D/pairs.tsv); do
  P=$D/$pair
  mapfile -t mixes < <(ls $P/store/*.derep.tsv | xargs -n1 basename | sed 's/.derep.tsv//')
  $B/run_mix_config.sh $P/runs/shared-pseudo-1e-40 pseudo 1e-40 $P/store "${mixes[@]}"
  isolated $P/runs/isolated-nopriors-1e-40 false 1e-40 $P/store "${mixes[@]}"
  echo "$pair done ($(date +%H:%M))"
done
echo OMEGA40_DONE
