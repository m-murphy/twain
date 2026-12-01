#!/usr/bin/env Rscript
# Filter paired-end Karstens et al. (2019) SRP155048 16S V4 dilution series identically
# for DADA2 1.28 (pool=FALSE and pool="pseudo") and twain / VSEARCH UNOISE.
#
# Usage: Rscript run_dada2.R <fastq_dir> <out_dir> <threads>

suppressPackageStartupMessages(library(dada2))

args <- commandArgs(trailingOnly = TRUE)
fq_dir <- args[1]
out_dir <- args[2]
threads <- as.integer(args[3])

dir.create(out_dir, recursive = TRUE, showWarnings = FALSE)
filt_dir <- file.path(out_dir, "filtered")
dir.create(filt_dir, recursive = TRUE, showWarnings = FALSE)

fnFs <- sort(list.files(fq_dir, pattern = "_1\\.fastq\\.gz$", full.names = TRUE))
fnRs <- sort(list.files(fq_dir, pattern = "_2\\.fastq\\.gz$", full.names = TRUE))
samples <- sub("_SRR.*$", "", basename(fnFs))
cat("Samples:", paste(samples, collapse = ", "), "\n")

filtFs <- file.path(filt_dir, paste0(samples, "_F_filt.fastq.gz"))
filtRs <- file.path(filt_dir, paste0(samples, "_R_filt.fastq.gz"))

# Inspect first-read lengths & filter cleanly for V4 2x250 MiSeq
# Karstens 2019 16S V4 (~253bp with primers or ~226bp trimmed; use trimLeft=c(19,20) or check!)
# Actually keep trimLeft=c(19,20) if primers are present, or check from R1/R2 first!
# We accept optional trimLeft args (args[4], args[5], args[6], args[7]) for exact matching.
tlF <- if (length(args) >= 4) as.integer(args[4]) else 0L
tlR <- if (length(args) >= 5) as.integer(args[5]) else 0L
trF <- if (length(args) >= 6) as.integer(args[6]) else 240L
trR <- if (length(args) >= 7) as.integer(args[7]) else 200L

cat(sprintf("filterAndTrim: trimLeft=(%d,%d), truncLen=(%d,%d), maxEE=(2,2)\n", tlF, tlR, trF, trR))
out <- filterAndTrim(fnFs, filtFs, fnRs, filtRs,
                     trimLeft = c(tlF, tlR), truncLen = c(trF, trR),
                     maxN = 0, maxEE = c(2, 2), truncQ = 2, rm.phix = TRUE,
                     compress = TRUE, multithread = threads)
rownames(out) <- samples
write.table(cbind(sample = samples, out), file.path(out_dir, "filter_stats.tsv"),
            sep = "\t", row.names = FALSE, quote = FALSE)

t0 <- proc.time()[3]
errF <- learnErrors(filtFs, multithread = threads, verbose = FALSE)
errR <- learnErrors(filtRs, multithread = threads, verbose = FALSE)
derepFs <- derepFastq(filtFs, verbose = FALSE)
derepRs <- derepFastq(filtRs, verbose = FALSE)
names(derepFs) <- samples
names(derepRs) <- samples

run_mode <- function(pool_mode, label) {
  t1 <- proc.time()[3]
  dadaFs <- dada(derepFs, err = errF, pool = pool_mode, multithread = threads, verbose = FALSE)
  dadaRs <- dada(derepRs, err = errR, pool = pool_mode, multithread = threads, verbose = FALSE)
  mergers <- mergePairs(dadaFs, derepFs, dadaRs, derepRs, verbose = FALSE)
  seqtab <- makeSequenceTable(mergers)
  seqtab_nc <- removeBimeraDenovo(seqtab, method = "consensus", multithread = threads, verbose = FALSE)
  dt <- proc.time()[3] - t1
  cat(sprintf("[DADA2 %s] %.1fs | raw ASVs=%d, nochim ASVs=%d, reads=%d\n",
              label, dt, ncol(seqtab), ncol(seqtab_nc), sum(seqtab_nc)))

  # Write long table: sample, asv, reads
  rows <- list()
  for (s in rownames(seqtab_nc)) {
    v <- seqtab_nc[s, ]
    v <- v[v > 0]
    if (length(v) > 0) {
      rows[[s]] <- data.frame(sample = s, asv = names(v), reads = as.integer(v), stringsAsFactors = FALSE)
    }
  }
  df <- do.call(rbind, rows)
  write.table(df, file.path(out_dir, paste0("dada2_", label, ".tsv")),
              sep = "\t", row.names = FALSE, quote = FALSE)
}

run_mode(FALSE, "pool_false")
run_mode("pseudo", "pool_pseudo")
cat(sprintf("Total DADA2 wall time: %.1fs\n", proc.time()[3] - t0))
