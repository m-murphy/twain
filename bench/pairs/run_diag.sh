#!/usr/bin/env bash
# Rerun the shared default (pseudo, 1e-120) per pair with --diag, plus each pure sample alone (its
# top F/R cluster per amplicon is the clone's own forward/reverse sequence).
set -uo pipefail
B=~/data/mad4hatter_bench; D=$B/pairs; O=$D/diag; mkdir -p $O
pairs=${*:-$(cut -f1 $D/pairs.tsv)}
for pair in $pairs; do
  P=$D/$pair
  mapfile -t mixes < <(ls $P/store/*.derep.tsv | xargs -n1 basename | sed 's/.derep.tsv//')
  EXTRA_DADA="--diag $O/$pair-shared" CORES=4 $B/run_mix_config.sh $O/runs/$pair-shared pseudo 1e-120 $P/store "${mixes[@]}"
  for s in $(awk -v p=$pair '$1==p' $D/pairs.tsv | cut -f2,3); do
    [ -f $O/pure-${s}_denoised.tsv ] && continue
    EXTRA_DADA="--diag $O/pure-$s" CORES=2 $B/run_mix_config.sh $O/runs/pure-$s false 1e-120 $B/catalog/AE_RND3-excl/store $s
  done
  echo "$pair diag done ($(date +%H:%M))"
done
