#!/usr/bin/env bash
# Verify R7 batch invariance (docs/design/evaluation.md):
# 1. Calibrate a run with `twain calibrate-run`.
# 2. Call the full run with `--calibration` and verify identical calls.tsv / samples.tsv to
#    in-run `call --model` (no --calibration).
# 3. Call several individual samples alone (`--sample <S> --calibration`) and verify bit-for-bit
#    identical rows in calls.tsv and samples.tsv to calling the full run.
set -euo pipefail

RUN="${1:-HFS22}"
KAPPA="${2:-0.15}"
B="${BENCH_DIR:-$HOME/data/mad4hatter_bench}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
IN="$REPO/bench/chpc/inputs_D1R1R2"
TARGET_DIR="$(cargo metadata --manifest-path "$REPO/Cargo.toml" --no-deps --format-version 1 | python3 -c 'import json,sys; print(json.load(sys.stdin)["target_directory"])')"
TP="$TARGET_DIR/release/twain"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "=== R7 batch-invariance check on $RUN (kappa=$KAPPA) ==="
$TP calibrate-run --from-level1 "$B/level1" --run-name "$RUN" -o "$TMP/cal.tsv" -t 5
ls -lh "$TMP/cal.tsv"
head -6 "$TMP/cal.tsv"

mkdir -p "$TMP/direct" "$TMP/cal_full"
(cd "$TMP/direct" && $TP call --from-level1 "$B/level1" --run-name "$RUN" --amplicon-info "$IN/amplicon_info.tsv" -o dada2.clusters.txt -t 5 --model --densities "$B/densities.tsv" --kappa "$KAPPA" --db "$B/db_zanz_p3.tsv")
(cd "$TMP/cal_full" && $TP call --from-level1 "$B/level1" --run-name "$RUN" --amplicon-info "$IN/amplicon_info.tsv" -o dada2.clusters.txt -t 5 --model --calibration "$TMP/cal.tsv" --densities "$B/densities.tsv" --kappa "$KAPPA" --db "$B/db_zanz_p3.tsv")

diff -u "$TMP/direct/calls.tsv" "$TMP/cal_full/calls.tsv"
diff -u "$TMP/direct/samples.tsv" "$TMP/cal_full/samples.tsv"
diff -u "$TMP/direct/dada2.clusters.txt" "$TMP/cal_full/dada2.clusters.txt"
echo "PASS: full run with --calibration is bit-for-bit identical to direct call --model"

# Pick 5 spread-out samples from samples.tsv (skip header) and call each one alone
N=0
while IFS= read -r s; do
  d="$TMP/solo_$s"
  mkdir -p "$d"
  (cd "$d" && $TP call --from-level1 "$B/level1" --run-name "$RUN" --amplicon-info "$IN/amplicon_info.tsv" -o dada2.clusters.txt -t 5 --model --calibration "$TMP/cal.tsv" --sample "$s" --densities "$B/densities.tsv" --kappa "$KAPPA" --db "$B/db_zanz_p3.tsv")
  diff -u <(awk -F'\t' -v s="$s" 'NR==1 || $1==s' "$TMP/direct/calls.tsv") "$d/calls.tsv"
  diff -u <(awk -F'\t' -v s="$s" 'NR==1 || $1==s' "$TMP/direct/samples.tsv") "$d/samples.tsv"
  echo "  PASS solo: $s"
  N=$((N + 1))
done < <(awk 'NR>1{print $1}' "$TMP/direct/samples.tsv" | awk 'NR%5==1' | head -5)
echo "ALL BATCH-INVARIANCE CHECKS PASSED ($N solo samples verified bit-for-bit)"
