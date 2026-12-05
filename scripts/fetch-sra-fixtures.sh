#!/usr/bin/env bash
# Downloads the SRA reader's golden fixtures: three MAD4HatTeR runs (SRR33216370's READ blobs
# use legacy v1 framing) as .sra from AWS Open Data and
# their R1/R2 FASTQs from ENA, checking every file's size and MD5 (ENA's published MD5s for the
# FASTQs; local MD5s for the .sra files, whose ODP ETags are multipart, not MD5s).
#
#   scripts/fetch-sra-fixtures.sh [DIR]      # default DIR: ./sra-fixtures
#   TWAIN_SRA_FIXTURE_DIR=DIR cargo test --release -- --ignored sra
#
# Existing files that already match are kept. About 160 MB in total.
set -euo pipefail

dir=${1:-sra-fixtures}
mkdir -p "$dir"

# name  bytes  md5  url
fixtures=(
  "SRR33216516.sra 26606217 a97856367d85b244f3b9e6bd63da7d1c https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR33216516/SRR33216516"
  "SRR33216516_1.fastq.gz 13737598 a1df1152fc3c9ea002829365889ea865 https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR332/016/SRR33216516/SRR33216516_1.fastq.gz"
  "SRR33216516_2.fastq.gz 14490425 ec6bb1232b84c84df1de9f53e4b8d191 https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR332/016/SRR33216516/SRR33216516_2.fastq.gz"
  "SRR11867614.sra 33381080 e9b7a561fada37c2f4d2f62c5c192ced https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR11867614/SRR11867614"
  "SRR11867614_1.fastq.gz 15812449 052bbcdb980600ff9d7a8d42c72cc942 https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR118/014/SRR11867614/SRR11867614_1.fastq.gz"
  "SRR11867614_2.fastq.gz 18074777 336ea6de88945c1fa733aac1bcd124bf https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR118/014/SRR11867614/SRR11867614_2.fastq.gz"
  "SRR33216370.sra 14158610 9b4d72bc60bc192944d43c92e04a4400 https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR33216370/SRR33216370"
  "SRR33216370_1.fastq.gz 7999557 f9a74f5b15879738cad88f19153169d0 https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR332/070/SRR33216370/SRR33216370_1.fastq.gz"
  "SRR33216370_2.fastq.gz 7594503 967cb48bf17a87b7dbb63e4a6c9013f3 https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR332/070/SRR33216370/SRR33216370_2.fastq.gz"
)

md5_of() {
  if command -v md5sum >/dev/null; then md5sum "$1" | cut -d' ' -f1; else md5 -q "$1"; fi
}

size_of() {
  wc -c <"$1" | tr -d ' '
}

ok() { # file bytes md5
  [[ -f $1 && $(size_of "$1") == "$2" && $(md5_of "$1") == "$3" ]]
}

failed=0
for entry in "${fixtures[@]}"; do
  read -r name bytes md5 url <<<"$entry"
  path="$dir/$name"
  if ok "$path" "$bytes" "$md5"; then
    echo "ok       $name"
    continue
  fi
  echo "fetching $name"
  curl --fail --location --retry 3 --silent --show-error -o "$path.part" "$url"
  if ok "$path.part" "$bytes" "$md5"; then
    mv "$path.part" "$path"
    echo "ok       $name"
  else
    echo "MISMATCH $name: got $(size_of "$path.part") bytes, MD5 $(md5_of "$path.part"); want $bytes, $md5" >&2
    failed=1
  fi
done
if [[ $failed == 0 ]]; then
  echo "Fixtures ready. Run: TWAIN_SRA_FIXTURE_DIR=$dir cargo test --release -- --ignored"
fi
exit $failed
