#!/usr/bin/env bash
# Run the stock pipeline and the rewrite with the same parameters on the single-sample example
# (deterministic: under 1e8 bases, so learnErrors uses every input) and compare all outputs.
#
# Usage: compare_flags.sh <label> [nextflow params...]
set -uo pipefail
bench=~/data/mad4hatter_bench
label=$1; shift
params=("$@")
out=$bench/runs/flags/$label
rm -rf "$out"; mkdir -p "$out"

run() { # <which> <repo>
  local d=$out/$1
  mkdir -p "$d"
  (cd "$d" && nextflow -log "$d/nextflow.log" run "$2/main.nf" \
    --readDIR "$bench/example_fastq" --outDIR "$d/results" --pools D1,R1,R2 ${params[@]+"${params[@]}"} \
    -c "$bench/bench.config" -c "$bench/bench-native.config" -w "$d/work" > "$d/stdout.txt" 2>&1)
  echo $? > "$d/exit"
}
run stock ~/Workspace/mad4hatter &
run rewrite ~/Workspace/mad4hatter-rewrite &
wait

s=$(cat "$out/stock/exit"); r=$(cat "$out/rewrite/exit")
if [[ $s != 0 || $r != 0 ]]; then
  err() { sed 's/\x1b\[[0-9;]*[mK]//g' "$out/$1/stdout.txt" | grep -m1 -E "ERROR ~|Error" | cut -c1-140; }
  echo "$label: exit stock=$s rewrite=$r"
  [[ $s != 0 ]] && echo "  stock:   $(err stock)"
  [[ $r != 0 ]] && echo "  rewrite: $(err rewrite)"
  exit 1
fi
diffs=()
while read -r f; do
  cmp -s "$out/stock/results/$f" "$out/rewrite/results/$f" || diffs+=("$f")
done < <(cd "$out/stock/results" && find . -type f ! -path './run/*' | sort)
missing=$(comm -3 <(cd "$out/stock/results" && find . -type f ! -path './run/*' | sort) \
                  <(cd "$out/rewrite/results" && find . -type f ! -path './run/*' | sort) | tr -d '\t' | tr '\n' ' ')
if [[ ${#diffs[@]} -eq 0 && -z $missing ]]; then
  echo "$label: all outputs identical ($(cd "$out/stock/results" && find . -type f ! -path './run/*' | wc -l | tr -d ' ') files)"
else
  echo "$label: DIFFERENT: ${diffs[*]} ${missing:+missing/extra: $missing}"
fi
