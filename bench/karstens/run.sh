#!/usr/bin/env bash
# End-to-end benchmark on Karstens et al. (2019, mSystems, SRP155048):
# ZymoBIOMICS 8-strain (9-ASV) 16S V4 3-fold serial dilution series (D0..D8) + Blank.
set -euo pipefail

THREADS=${1:-6}
REPO_ROOT=$(cd "$(dirname "$0")/../.." && pwd)
DATA_ROOT=~/data/karstens_bench
WORK="$DATA_ROOT/runs"
FQ_DIR="$DATA_ROOT/fastq"
ZYMO_FA="$DATA_ROOT/ref/zymo_v4.fasta"
TARGET_DIR=$(cargo metadata --no-deps --format-version 1 --manifest-path "$REPO_ROOT/Cargo.toml" | python3 -c "import sys,json; print(json.load(sys.stdin)['target_directory'])")
TWAIN="$TARGET_DIR/release/twain"
NATIVE_ROOT=~/data/mad4hatter_bench/native
export PATH="$NATIVE_ROOT/bin:/opt/homebrew/bin:$PATH"

mkdir -p "$WORK"

# Inspect read lengths and check if 16S V4 primers (515F/806R) are present on raw reads
python3 - <<'PY'
import gzip, glob, os
fqs = sorted(glob.glob(os.path.expanduser("~/data/karstens_bench/fastq/D0_*_1.fastq.gz")))
for p in fqs[:1]:
    with gzip.open(p, "rt") as fh:
        fh.readline(); seq = fh.readline().strip()
        print("D0 R1 len:", len(seq), "prefix:", seq[:30])
fqs2 = sorted(glob.glob(os.path.expanduser("~/data/karstens_bench/fastq/D0_*_2.fastq.gz")))
for p in fqs2[:1]:
    with gzip.open(p, "rt") as fh:
        fh.readline(); seq = fh.readline().strip()
        print("D0 R2 len:", len(seq), "prefix:", seq[:30])
PY

# 1. Filter identically + run DADA2 1.28 (pool=FALSE and pool="pseudo")
#    Karstens SRP155048 16S V4 2x251 MiSeq (primers already stripped; trimLeft=(15,15) matches Karstens 223bp ASVs)
TLF=${TLF:-15}
TLR=${TLR:-15}
TRF=${TRF:-240}
TRR=${TRR:-200}

R_LIBS_USER="$NATIVE_ROOT/Rlib" R_ENVIRON_USER=/dev/null \
  Rscript "$REPO_ROOT/bench/karstens/run_dada2.R" "$FQ_DIR" "$WORK" "$THREADS" "$TLF" "$TLR" "$TRF" "$TRR"

# 2. Pack the exact same filtered paired FASTQs into twain derep stores
DEREP="$WORK/derep"
mkdir -p "$DEREP"
for r1 in "$WORK"/filtered/*_F_filt.fastq.gz; do
  s=$(basename "$r1" _F_filt.fastq.gz)
  r2="$WORK/filtered/${s}_R_filt.fastq.gz"
  if [[ ! -f "$DEREP/$s.derep.bin" ]]; then
    python3 "$REPO_ROOT/bench/dada2_paper/fastq_to_derep.py" \
      -1 "$r1" -2 "$r2" -s "$s" -l "16S_V4" -o "$DEREP"
  fi
done

# 3. Run VSEARCH UNOISE3 on exact same derep store
python3 "$REPO_ROOT/bench/baselines/run_vsearch_unoise.py" \
  --derep-dir "$DEREP" --out-dir "$WORK/vsearch_unoise" \
  --vsearch /opt/homebrew/bin/vsearch --minsize 4 --alpha 2.0 --threads "$THREADS"

# 4. Run twain --model --contamination (default min-share=0.005 vs min-share=0 + mr3)
mkdir -p "$WORK/twain_default" "$WORK/twain_mr3"
"$TWAIN" call --derep-dir "$DEREP" --amplicon-info "$DEREP/amplicon_info.tsv" \
  --model --contamination --min-share 0.001 -t "$THREADS" \
  -o "$WORK/twain_default/dada2.clusters.txt" > "$WORK/twain_default/call.log" 2>&1

"$TWAIN" call --derep-dir "$DEREP" --amplicon-info "$DEREP/amplicon_info.tsv" \
  --model --contamination --min-share 0 --min-reads 3 -t "$THREADS" \
  -o "$WORK/twain_mr3/dada2.clusters.txt" > "$WORK/twain_mr3/call.log" 2>&1

# 5. Score everything
python3 "$REPO_ROOT/bench/karstens/score_karstens.py" "$WORK" "$ZYMO_FA"
