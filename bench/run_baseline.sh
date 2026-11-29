#!/usr/bin/env bash
# Run the pipeline once for benchmarking (stock checkout by default; set REPO for another).
# EXTRA_ARGS is appended to the nextflow command line.
#
# Usage: run_baseline.sh <dataset_dir_name> <label> [native] [seeded]
#   e.g. run_baseline.sh pipeline_test_dataset native-unseeded1 native
#        run_baseline.sh pipeline_test_dataset native-seeded native seeded
#
# Results land in ~/data/mad4hatter_bench/runs/<dataset>/<label>/ with the Nextflow
# trace, report, timeline and log alongside the pipeline outputs.
set -euo pipefail

bench=~/data/mad4hatter_bench
repo=${REPO:-~/Workspace/mad4hatter}  # override to run another checkout
dataset=$1
label=$2
shift 2
flags=" $* "

run_dir=$bench/runs/$dataset/$label
mkdir -p "$run_dir"

configs=(-c "$bench/bench.config")
if [[ $flags == *" native "* ]]; then
  configs+=(-c "$bench/bench-native.config")
fi
if [[ $flags == *" seeded "* ]]; then
  configs+=(-c "$bench/bench-seeded.config")
fi

cd "$run_dir"
start=$(date +%s)
nextflow -log "$run_dir/nextflow.log" run "$repo/main.nf" \
  --readDIR "$bench/$dataset" \
  --outDIR "$run_dir/results" \
  --pools D1,R1,R2 \
  --gtrim true \
  "${configs[@]}" \
  -w "$run_dir/work" \
  -with-trace "$run_dir/trace.txt" \
  -with-report "$run_dir/report.html" \
  -with-timeline "$run_dir/timeline.html" \
  ${EXTRA_ARGS:-} \
  > "$run_dir/stdout.txt" 2>&1 && status=0 || status=$?
echo "$status $(( $(date +%s) - start ))" > "$run_dir/run.status"
exit $status
