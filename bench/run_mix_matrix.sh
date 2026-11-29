#!/usr/bin/env bash
# Run the mixture configs for one pair; then the isolated (one mixture per run) config.
B=~/data/mad4hatter_bench; P=$B/mixtures/pc-1130
mapfile -t samples < <(ls $P/store/*.derep.tsv | xargs -n1 basename | sed 's/.derep.tsv//')
for cfg in "false 1e-120" "true 1e-120" "pseudo 1e-40" "false 1e-40"; do
  set -- $cfg
  s=$(date +%s); $B/run_mix_config.sh $P/runs/shared-$1-$2 $1 $2 $P/store "${samples[@]}" && echo "shared-$1-$2: $(( $(date +%s)-s )) s" || echo "shared-$1-$2 FAILED"
done
# Isolated: each mixture alone (pseudo-pooling then has no other samples to draw priors from).
s=$(date +%s)
printf '%s\n' "${samples[@]}" | CORES=2 xargs -P 5 -I{} $B/run_mix_config.sh $P/runs/isolated/{} pseudo 1e-120 $P/store {}
mkdir -p $P/runs/isolated-pseudo-1e-120
head -1 $P/runs/isolated/${samples[0]}/allele_data.txt > $P/runs/isolated-pseudo-1e-120/allele_data.txt
for x in "${samples[@]}"; do tail -n +2 $P/runs/isolated/$x/allele_data.txt >> $P/runs/isolated-pseudo-1e-120/allele_data.txt; done
echo "isolated: $(( $(date +%s)-s )) s"
echo MIX_MATRIX_DONE
