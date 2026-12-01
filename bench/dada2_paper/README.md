# DADA2 (2016) Mock Community Benchmark

Reproduces the **Balanced** (`ERR777695`, Schirmer et al. 2015 DS 35) and **Extreme**
(`SRR2990088`, Callahan et al. 2016) paired-end 16S V4 benchmarks from Callahan et al.
(*Nature Methods* 2016; `docs/references/dada2-2016/PMC4927377.md`) to compare DADA2 1.28
against `twain` on identical filtered paired reads.

## Layout

- `run_dada2.R` — applies the exact `filterAndTrim` settings from `Balanced_Final.Rmd` /
  `Extreme_Final.Rmd` (`maxN=0, maxEE=2, truncQ=2, trimLeft=c(20,20)`, `truncLen=c(240,220)`
  for Balanced and `c(240,200)` for Extreme) and runs DADA2 1.28 (`learnErrors` and
  `selfConsist=TRUE`, `OMEGA_A=1e-40`, `mergePairs`, `isBimeraDenovo(allowOneOff=TRUE)`).
- `fastq_to_derep.py` — packs the exact same filtered paired FASTQs into a single-locus
  (`16S_V4`) `twain` derep store (`<sample>.derep.{tsv,bin}` + `amplicon_info.tsv`).
- `score.R` — classifies output sequences (`Reference`, `Exact`, `One Off`, `Other`),
  counts recovered `Reference Strains` using DADA2's `nweval(..., band=-1)` against
  `BalancedRefSeqs.fasta` / `ExtremeRefSeqs.fasta` and the paper's precomputed nt BLAST
  tables (`unqsM_bal_blast.txt` / `unqsM_ex_blast.txt`), and reports Extreme recovery by
  Supplementary Table 2 dilution tier ($10^0$–$10^{-5}$).
- `run.sh` — end-to-end runner (`bench/dada2_paper/run.sh [balanced|extreme|all] [threads]`).

## Local data (`~/data/dada2_paper_bench`, not committed)

```sh
mkdir -p ~/data/dada2_paper_bench/{balanced,extreme,sdr}
curl -fL https://stacks.stanford.edu/file/druid:mh194vj6733/Balanced_Data.zip -o ~/data/dada2_paper_bench/sdr/Balanced_Data.zip
curl -fL https://stacks.stanford.edu/file/druid:mh194vj6733/Extreme_Data.zip  -o ~/data/dada2_paper_bench/sdr/Extreme_Data.zip
unzip -qo ~/data/dada2_paper_bench/sdr/Balanced_Data.zip -d ~/data/dada2_paper_bench/sdr/balanced
unzip -qo ~/data/dada2_paper_bench/sdr/Extreme_Data.zip  -d ~/data/dada2_paper_bench/sdr/extreme
curl -fL https://ftp.sra.ebi.ac.uk/vol1/fastq/ERR777/ERR777695/ERR777695_1.fastq.gz -o ~/data/dada2_paper_bench/balanced/ERR777695_1.fastq.gz
curl -fL https://ftp.sra.ebi.ac.uk/vol1/fastq/ERR777/ERR777695/ERR777695_2.fastq.gz -o ~/data/dada2_paper_bench/balanced/ERR777695_2.fastq.gz
# Extreme (SRR2990088) via NCBI AWS S3 open-data mirror (fast, MD5 93e8d9cafea704282df5f33dbc0f1e5d):
curl -fL https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR2990088/SRR2990088 -o ~/data/dada2_paper_bench/extreme/SRR2990088.sra
fasterq-dump --split-files -e 6 -O ~/data/dada2_paper_bench/extreme ~/data/dada2_paper_bench/extreme/SRR2990088.sra
rm ~/data/dada2_paper_bench/extreme/SRR2990088.sra
```
