#!/usr/bin/env bash
# Re-run every CUTADAPT task of a baseline run with `m4h demux` and compare outputs exactly:
# decompressed per-amplicon FASTQs, SAMPLEsummary and AMPLICONsummary.
#
# Usage: verify_demux.sh <baseline_run_dir> <m4h_binary> [out_dir]
set -euo pipefail

run=$1
m4h=$2
out=${3:-$(mktemp -d)}
mkdir -p "$out"

amplicon_info=$(ls "$run"/work/*/*/amplicon_info.tsv 2>/dev/null | head -1)
[[ -n $amplicon_info ]] || { echo "no amplicon_info.tsv found in $run/work" >&2; exit 2; }

fail=0
printf "%-45s %8s %8s %6s %s\n" sample cut_s m4h_s files result
while IFS=$'\t' read -r workdir tag; do
  cmd=$(cat "$workdir/.command.sh")
  r1=$(sed -nE 's/.*-1 ([^ ]+).*/\1/p' <<<"$cmd")
  r2=$(sed -nE 's/.*-2 ([^ ]+).*/\1/p' <<<"$cmd")
  gtrim=$(sed -nE 's/.*-g ([^ ]+).*/\1/p' <<<"$cmd")
  q=$(sed -nE 's/.*-q ([^ ]+).*/\1/p' <<<"$cmd")
  m=$(sed -nE 's/.*-m ([^ ]+).*/\1/p' <<<"$cmd")
  e=$(sed -nE 's/.*-e ([^ ]+).*/\1/p' <<<"$cmd")
  flags=(-m "$m" -q "$q" -e "${e:-0}"); [[ $gtrim == true ]] && flags+=(--nextseq)

  d=$out/$tag; rm -rf "$d"; mkdir -p "$d"
  start=$(python3 -c 'import time; print(time.time())')
  (cd "$d" && "$m4h" demux -1 "$(readlink -f "$workdir/$r1")" -2 "$(readlink -f "$workdir/$r2")" \
      -a "$amplicon_info" -o demultiplexed_fastqs "${flags[@]}")
  secs=$(python3 -c "import time; print(f'{time.time()-$start:.1f}')")
  cut_s=$(awk '/real/{print $1}' "$workdir/.command.time" 2>/dev/null || echo "?")

  result=ok
  nfiles=0
  for f in "$workdir"/demultiplexed_fastqs/*.fastq.gz; do
    nfiles=$((nfiles + 1))
    g=$d/demultiplexed_fastqs/$(basename "$f")
    if [[ ! -f $g ]] || ! cmp -s <(gzip -dc "$f") <(gzip -dc "$g"); then
      result="DIFF $(basename "$f")"; break
    fi
  done
  [[ $result == ok ]] && [[ $(ls "$d"/demultiplexed_fastqs | wc -l) -ne $nfiles ]] && result="file count differs"
  for s in SAMPLEsummary AMPLICONsummary; do
    [[ $result == ok ]] && ! cmp -s "$workdir/$tag.$s.txt" "$d/$tag.$s.txt" && result="DIFF $s"
  done
  [[ $result == ok ]] || fail=1
  printf "%-45s %8s %8s %6s %s\n" "$tag" "$cut_s" "$secs" "$nfiles" "$result"
done < <(awk -F'\t' 'NR==1{for(i=1;i<=NF;i++) c[$i]=i; next} $c["name"] ~ /CUTADAPT/ && $c["status"]=="COMPLETED" {print $c["workdir"] "\t" $c["tag"]}' "$run/trace.txt")
exit $fail
