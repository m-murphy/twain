#!/usr/bin/env bash
# Run dada_overlaps.R in --derep-dir mode on m4h output, with the seeded R profile.
# Usage: run_dada_derep.sh <dada_overlaps.R> <derep_dir> <amplicon_info.tsv> <out_dir> [sample_order] [cores]
set -euo pipefail
script=$1; derep=$2; ai=$3; out=$4; order=${5:-}; cores=${6:-6}
bench=~/data/mad4hatter_bench
rm -rf "$out"; mkdir -p "$out"; cd "$out"
export PATH=$bench/native/bin:/opt/homebrew/opt/coreutils/libexec/gnubin:$PATH
export R_LIBS_USER=$bench/native/Rlib R_ENVIRON_USER=/dev/null
export R_PROFILE_USER=$bench/rprofile/seeded.Rprofile
extra=(); [[ -n $order ]] && extra=(--sample-order "$order")
/usr/bin/time -l -o time.txt Rscript "$script" --derep-dir "$derep" --ampliconFILE "$ai" \
  --pool pseudo --band-size 16 --omega-a 1e-120 --maxEE 3 --max-mismatch 0 --cores "$cores" \
  --concat-non-overlaps "${extra[@]}" > stdout.txt 2> stderr.txt
awk '/real/{printf "wall %.0f s  ", $1} /maximum resident/{printf "peak %.0f MB\n", $1/1048576}' time.txt
