#!/usr/bin/env bash
# run_mix_config.sh <out_dir> <pool> <omega_a> <store_dir> <sample>...
# DADA2 (rewrite, --derep-dir mode, seed 1) + m4h annotate on the given samples' stores.
set -euo pipefail
out=$1; pool=$2; omega=$3; store=$4; shift 4
bench=~/data/mad4hatter_bench
rm -rf "$out"; mkdir -p "$out/derep"
for s in "$@"; do ln -s "$store/$s.derep.bin" "$store/$s.derep.tsv" "$out/derep/"; done
cd "$out"
export PATH=$bench/native/bin:$PATH R_LIBS_USER=$bench/native/Rlib R_ENVIRON_USER=/dev/null
Rscript ~/Workspace/mad4hatter-rewrite/bin/dada_overlaps.R --derep-dir derep --ampliconFILE /Users/mmurphy/data/mad4hatter_bench/runs/AE_RND3/rewrite/work/03/f9f746e95033a65fdc9c5ece16519f/amplicon_info.tsv   --pool "$pool" --band-size 16 --omega-a "$omega" --maxEE 3 --max-mismatch 0 --cores ${CORES:-6}   --concat-non-overlaps --seed 1 ${EXTRA_DADA:-} > dada.log 2>&1
~/Workspace/mad4hatter-rewrite/tools/m4h/target/release/m4h annotate --clusters dada2.clusters.txt   --reference /Users/mmurphy/data/mad4hatter_bench/runs/AE_RND3/rewrite/work/ea/6d27a4655df9be243195bfe0feddfb/reference.fasta --amplicon-info /Users/mmurphy/data/mad4hatter_bench/runs/AE_RND3/rewrite/work/03/f9f746e95033a65fdc9c5ece16519f/amplicon_info.tsv --trf-mask /Users/mmurphy/data/mad4hatter_bench/runs/AE_RND3/rewrite/work/ca/6a6eac4193d188d98709da8c0b74eb/reference.fasta.2.7.7.80.10.25.3.mask > annotate.log 2>&1
