#!/usr/bin/env Rscript
# Filter paired FASTQs identically to Callahan et al. (2016) and run DADA2 1.28.
#
# Usage:
#   Rscript run_dada2.R <dataset> <fnF> <fnR> <out_dir> [threads]
# where <dataset> is "balanced" or "extreme".

suppressPackageStartupMessages({
  library(dada2)
})

args <- commandArgs(trailingOnly = TRUE)
if (length(args) < 4) {
  stop("Usage: run_dada2.R <balanced|extreme> <fnF> <fnR> <out_dir> [threads]")
}
dataset <- tolower(args[1])
fnF <- args[2]
fnR <- args[3]
out_dir <- args[4]
threads <- if (length(args) >= 5) as.integer(args[5]) else 4L

dir.create(out_dir, recursive = TRUE, showWarnings = FALSE)

# Paper's exact filter & trim parameters (Balanced_Final.Rmd / Extreme_Final.Rmd)
if (dataset == "balanced") {
  trunc_len <- c(240, 220)
  trim_left <- c(20, 20)
} else if (dataset == "extreme") {
  trunc_len <- c(240, 200)
  trim_left <- c(20, 20)
} else {
  stop("Unknown dataset: ", dataset)
}

filtF <- file.path(out_dir, paste0(dataset, "_F_filt.fastq.gz"))
filtR <- file.path(out_dir, paste0(dataset, "_R_filt.fastq.gz"))

cat(sprintf("[%s] dada2 %s | filtering (%s, %s)...\n", dataset, as.character(packageVersion("dada2")), basename(fnF), basename(fnR)))
t0 <- proc.time()[3]
if (!file.exists(filtF) || !file.exists(filtR)) {
  out <- filterAndTrim(
    fnF, filtF, fnR, filtR,
    maxN = 0, maxEE = c(2, 2), truncQ = 2,
    truncLen = trunc_len, trimLeft = trim_left,
    rm.phix = FALSE, compress = TRUE, multithread = FALSE
  )
  write.table(out, file.path(out_dir, "filter_stats.tsv"), sep = "\t", quote = FALSE, col.names = NA)
  print(out)
} else {
  cat("  reusing existing filtered FASTQs\n")
}
t_filt <- proc.time()[3] - t0

if (file.exists(file.path(out_dir, "dada2_timing.tsv")) &&
    file.exists(file.path(out_dir, "dada2_128_selfconsist_nochim_fr.tsv"))) {
  cat("  reusing existing DADA2 1.28 outputs\n")
  print(read.table(file.path(out_dir, "dada2_timing.tsv"), header = TRUE, sep = "\t"))
  quit(save = "no", status = 0)
}

# Core DADA2 1.28 pipeline (timed separately from filtering)
t1 <- proc.time()[3]
derepF <- derepFastq(filtF, verbose = FALSE)
derepR <- derepFastq(filtR, verbose = FALSE)
t_derep <- proc.time()[3] - t1

# 1) Standard DADA2 1.28 workflow: learnErrors + dada(OMEGA_A=1e-40)
t2 <- proc.time()[3]
errF <- learnErrors(derepF, multithread = threads, verbose = FALSE)
errR <- learnErrors(derepR, multithread = threads, verbose = FALSE)
dadaF <- dada(derepF, err = errF, OMEGA_A = 1e-40, multithread = threads, verbose = FALSE)
dadaR <- dada(derepR, err = errR, OMEGA_A = 1e-40, multithread = threads, verbose = FALSE)
merger <- mergePairs(dadaF, derepF, dadaR, derepR, verbose = FALSE)
# Paper removed bimeras on F/R before/after merge; also test standard merged isBimeraDenovo
bimF <- isBimeraDenovo(dadaF, allowOneOff = TRUE, verbose = FALSE)
bimR <- isBimeraDenovo(dadaR, allowOneOff = TRUE, verbose = FALSE)
merger_nochim_fr <- merger[!bimF[merger$forward] & !bimR[merger$reverse], ]
seqtab_raw <- makeSequenceTable(list(sample = merger))
bimM <- isBimeraDenovo(seqtab_raw, allowOneOff = TRUE, verbose = FALSE)
t_dada_learn <- proc.time()[3] - t2

# Write raw merged, FR-chimera-filtered (paper style), and merged-chimera-filtered (1.28 style)
write_seqtab <- function(df, path) {
  # Collapse duplicate merged sequences (sum abundances)
  agg <- tapply(df$abundance, df$sequence, sum)
  agg <- sort(agg, decreasing = TRUE)
  write.table(
    data.frame(sequence = names(agg), abundance = as.integer(agg)),
    path, sep = "\t", row.names = FALSE, quote = FALSE
  )
}

write_seqtab(merger, file.path(out_dir, "dada2_128_merged_raw.tsv"))
write_seqtab(merger_nochim_fr, file.path(out_dir, "dada2_128_merged_nochim_fr.tsv"))
seqtab_nochim_m <- seqtab_raw[, !bimM, drop = FALSE]
agg_m <- sort(seqtab_nochim_m[1, ], decreasing = TRUE)
write.table(
  data.frame(sequence = names(agg_m), abundance = as.integer(agg_m)),
  file.path(out_dir, "dada2_128_merged_nochim_m.tsv"),
  sep = "\t", row.names = FALSE, quote = FALSE
)

# 2) Paper-style selfConsist = TRUE mode (closest to DADA2 0.99.8 in Callahan et al. 2016)
t3 <- proc.time()[3]
dadaF_sc <- dada(derepF, err = NULL, selfConsist = TRUE, OMEGA_A = 1e-40, multithread = threads, verbose = FALSE)
dadaR_sc <- dada(derepR, err = NULL, selfConsist = TRUE, OMEGA_A = 1e-40, multithread = threads, verbose = FALSE)
merger_sc <- mergePairs(dadaF_sc, derepF, dadaR_sc, derepR, verbose = FALSE)
bimF_sc <- isBimeraDenovo(dadaF_sc, allowOneOff = TRUE, verbose = FALSE)
bimR_sc <- isBimeraDenovo(dadaR_sc, allowOneOff = TRUE, verbose = FALSE)
merger_sc_nochim <- merger_sc[!bimF_sc[merger_sc$forward] & !bimR_sc[merger_sc$reverse], ]
t_dada_sc <- proc.time()[3] - t3

write_seqtab(merger_sc_nochim, file.path(out_dir, "dada2_128_selfconsist_nochim_fr.tsv"))

timing <- data.frame(
  dataset = dataset,
  reads_filtered = sum(derepF$uniques),
  unique_F = length(derepF$uniques),
  unique_R = length(derepR$uniques),
  filter_s = round(t_filt, 2),
  derep_s = round(t_derep, 2),
  dada_learn_s = round(t_dada_learn, 2),
  dada_selfconsist_s = round(t_dada_sc, 2),
  threads = threads
)
write.table(timing, file.path(out_dir, "dada2_timing.tsv"), sep = "\t", row.names = FALSE, quote = FALSE)
print(timing)
