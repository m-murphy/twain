#!/usr/bin/env bash
#SBATCH --job-name=teaparty-bench
#SBATCH --output=logs/%x-%j.out
#SBATCH --cpus-per-task=32
#SBATCH --mem=64G
#SBATCH --time=04:00:00
#
# Benchmark one sequencing run on CoreHPC: demux every sample, then call alleles with
# DADA2 (v1.0 settings, in the mad4hatter v1.0.0 image) and/or teaparty, each followed by annotate.
# Reads FASTQs straight from the lab share; writes to scratch.
#
# Env (pass with chpc submit --env):
#   FASTQ_DIR  directory with <sample>_R1_001.fastq.gz / _R2_001 pairs (Undetermined is skipped)
#   NAME       run name; output goes to $SCRATCH_BENCH/<NAME>/
#   STEPS      comma list of demux, dada2, call (default: demux,dada2,call)
#   GLOB       optional filename filter for R1 files (default: *_R1_001.fastq.gz)
#   CALL_LABEL label for the teaparty call output (default: tp)
#   CALL_OPTS  extra options for teaparty call
set -euo pipefail
: "${FASTQ_DIR:?}" "${NAME:?}"
STEPS=${STEPS:-demux,dada2,call}
GLOB=${GLOB:-*_R1_001.fastq.gz}
CALL_LABEL=${CALL_LABEL:-tp}
S=/mnt/scratch/user/mamurphy
T=$S/teaparty
TP=$T/target/release/teaparty
SIF=$S/tools/images/mad4hatter_v1.0.0.sif
IN=$T/bench/chpc/inputs_D1R1R2
OUT=$S/bench/$NAME
CPUS=${SLURM_CPUS_PER_TASK:-4}
mkdir -p "$OUT"
cd "$OUT"
has() { [[ ",$STEPS," == *",$1,"* ]]; }
stamp() { echo "[$(date +%H:%M:%S)] $*"; }

annotate() {   # $1: results dir containing dada2.clusters.txt; $2: extra annotate flags
  (cd "$1" && "$TP" annotate --clusters dada2.clusters.txt --reference "$IN/reference.fasta" \
    --amplicon-info "$IN/amplicon_info.tsv" --trf-mask "$IN/reference.fasta.2.7.7.80.10.25.3.mask" \
    --homopolymer-threshold 5 --alignment-threshold 60 $2 > annotate.log 2>&1)
}

if has demux; then
  stamp "demux: $(ls "$FASTQ_DIR"/$GLOB | grep -v Undetermined | wc -l) samples, $CPUS at a time"
  mkdir -p derep summaries
  ls "$FASTQ_DIR"/$GLOB | grep -v /Undetermined | while read -r r1; do echo "$r1"; done |
    xargs -P "$CPUS" -I{} bash -c 'r1="$1"; r2="${r1/_R1_001/_R2_001}"; cd summaries &&
      "$2" demux -1 "$r1" -2 "$r2" -a "$3/amplicon_info.tsv" -m 100 -q 20 -e 0 --nextseq \
        --max-ee 3 --no-fastq --derep-dir ../derep > /dev/null 2>> ../demux.err' _ {} "$TP" "$IN"
  stamp "demux done: $(ls derep/*.derep.tsv | wc -l) stores"
fi

if has dada2; then
  stamp "dada2 (pseudo, 1e-120) on $CPUS cores"
  mkdir -p dada2/results
  (cd dada2/results && apptainer exec --bind "$S" "$SIF" Rscript "$T/R/dada_overlaps.R" \
    --derep-dir "$OUT/derep" --ampliconFILE "$IN/amplicon_info.tsv" --pool pseudo --band-size 16 \
    --omega-a 1E-120 --maxEE 3 --max-mismatch 0 --cores "$CPUS" --concat-non-overlaps --seed 1 \
    > dada.log 2>&1)
  annotate dada2/results ""
  stamp "dada2 done"
fi

if has call; then
  stamp "teaparty call ($CALL_LABEL)"
  mkdir -p "$CALL_LABEL/results"
  (cd "$CALL_LABEL/results" && "$TP" call --derep-dir "$OUT/derep" --amplicon-info "$IN/amplicon_info.tsv" \
    --reference "$IN/reference.fasta" --evidence-dir evidence --level1-dir "$OUT/level1" --run-name "$NAME" \
    --threads "$CPUS" ${CALL_OPTS:-} > call.log 2>&1)
  annotate "$CALL_LABEL/results" "--no-collapse"
  stamp "call done"
fi
