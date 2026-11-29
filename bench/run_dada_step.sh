#!/usr/bin/env bash
# Re-run only the DADA2 step of a baseline run, with a given dada_overlaps.R, in a fresh
# directory that mirrors the original task's staging (same demultiplexed_fastqsN -> sample
# assignment, which learnErrors' seeded shuffle depends on). Uses the native environment and
# the seeded R profile.
#
# Usage: run_dada_step.sh <baseline_run_dir> <dada_overlaps.R> <out_dir> [cores]
set -euo pipefail

run=$1
script=$2
out=$3
cores=${4:-6}
bench=~/data/mad4hatter_bench

task=$(awk -F'\t' 'NR==1{for(i=1;i<=NF;i++) c[$i]=i; next} $c["name"] ~ /DADA2_ANALYSIS/ {print $c["workdir"]}' "$run/trace.txt")
[[ -d $task ]] || { echo "no DADA2_ANALYSIS task in $run" >&2; exit 2; }

rm -rf "$out"; mkdir -p "$out"
for d in "$task"/demultiplexed_fastqs*; do
  src=$(readlink -f "$d")
  mkdir "$out/$(basename "$d")"
  for f in "$src"/*.fastq.gz; do ln -s "$f" "$out/$(basename "$d")/"; done
done
ln -s "$(readlink -f "$task/amplicon_info.tsv")" "$out/amplicon_info.tsv"

# Same arguments as the original task, with the script and core count swapped in.
cmd=$(grep -v '^#!' "$task/.command.sh" | tr '\n' ' ')
cmd=$(sed -E "s#Rscript [^ ]*dada_overlaps.R#Rscript $script#; s#--cores [0-9]+#--cores $cores#" <<<"$cmd")

cd "$out"
export PATH=$bench/native/bin:/opt/homebrew/opt/coreutils/libexec/gnubin:$PATH
export R_LIBS_USER=$bench/native/Rlib R_ENVIRON_USER=/dev/null
export R_PROFILE_USER=$bench/rprofile/seeded.Rprofile
/usr/bin/time -l -o time.txt bash -c "$cmd" > stdout.txt 2> stderr.txt
awk '/real/{printf "wall %.0f s  ", $1} /maximum resident/{printf "peak %.0f MB\n", $1/1048576}' time.txt
