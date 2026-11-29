#!/usr/bin/env bash
# Baseline the ISGlobal lab mixtures with the rewrite pipeline (native, seeded by default), one run at a time.
set -uo pipefail
B=~/data/mad4hatter_bench
for run in BOH22 HFS22; do
  REPO=~/Workspace/mad4hatter-rewrite EXTRA_ARGS="-c $B/isglobal/cap6.config" \
    nice -n 15 $B/run_baseline.sh isglobal/fastq/$run rewrite native
  echo "$run: $(cat $B/runs/isglobal/fastq/$run/rewrite/run.status)"
done
