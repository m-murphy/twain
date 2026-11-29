#!/usr/bin/env bash
# Baseline the coded mixture-control runs with the pipeline (mad4hatter rewrite checkout, native,
# 6 cores), then rerun DADA2 with pool=false, OMEGA_A 1e-40 and catalog priors.
set -uo pipefail
B=~/data/mad4hatter_bench; H=$(cd "$(dirname "$0")/.." && pwd)
RUNS=(ENV_MixtureCTRL SEQ_051520_SA)
for run in "${RUNS[@]}"; do
  REPO=~/Workspace/mad4hatter-rewrite EXTRA_ARGS="-c $H/cap6.config" \
    nice -n 15 $B/run_baseline.sh envmix/fastq/$run rewrite native
  echo "$run: $(cat $B/runs/envmix/fastq/$run/rewrite/run.status)"
done
$H/run_settings.sh envmix/fastq pool-false false 1e-120 -- "${RUNS[@]}"
$H/run_settings.sh envmix/fastq omega40 pseudo 1e-40 -- "${RUNS[@]}"
$H/run_settings.sh envmix/fastq catalog pseudo 1e-120 catalog -- "${RUNS[@]}"
