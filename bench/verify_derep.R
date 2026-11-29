# Compare m4h's filter + dereplication with dada2's filterAndTrim + derepFastq.
#
# Usage: Rscript verify_derep.R <m4h_derep_dir> <stock_dada_step_dir>
#   <stock_dada_step_dir> is a run of the stock dada_overlaps.R (it holds filterAndTrim's
#   output under demultiplexed_fastqs*/filtered/).
suppressPackageStartupMessages(library(dada2))
args <- commandArgs(TRUE)
derep_dir <- args[1]
stock_dir <- args[2]

read_tsv <- function(pattern) {
  fs <- list.files(derep_dir, pattern = pattern, full.names = TRUE)
  do.call(rbind, lapply(fs, function(f) read.delim(gzfile(f), stringsAsFactors = FALSE, colClasses = "character")))
}
uniques <- read_tsv("\\.uniques\\.tsv\\.gz$")
filt <- read_tsv("\\.filter\\.tsv\\.gz$")

m4h_derep <- function(rows) {
  counts <- as.integer(rows$count)
  sums <- lapply(strsplit(rows$qual_sums, ",", fixed = TRUE), as.integer)
  width <- max(lengths(sums))
  quals <- t(vapply(sums, function(s) c(s, rep(NA_integer_, width - length(s))), integer(width))) / counts
  if (length(sums) == 1) quals <- matrix(quals, nrow = 1)
  list(uniques = setNames(counts, rows$sequence), quals = quals)
}

stock_files <- list.files(stock_dir, pattern = "_F_filt\\.fastq\\.gz$", recursive = TRUE, full.names = TRUE)
stock_names <- sub("_F_filt\\.fastq\\.gz$", "", basename(stock_files))
m4h_names <- filt$sample_name[as.integer(filt$reads_out) > 0]

cat("sample-amplicons with reads: stock", length(stock_names), " m4h", length(m4h_names), "\n")
if (!setequal(stock_names, m4h_names)) {
  cat("only stock:", head(setdiff(stock_names, m4h_names)), "\n")
  cat("only m4h:  ", head(setdiff(m4h_names, stock_names)), "\n")
}

bad <- 0
for (i in seq_along(stock_files)) {
  name <- stock_names[i]
  for (d in c("F", "R")) {
    f <- if (d == "F") stock_files[i] else sub("_F_filt", "_R_filt", stock_files[i])
    ref <- derepFastq(f)
    got <- m4h_derep(uniques[uniques$sample_name == name & uniques$direction == d, ])
    same <- identical(names(ref$uniques), names(got$uniques)) &&
      identical(unname(ref$uniques), unname(got$uniques)) &&
      identical(unname(ref$quals), unname(got$quals))
    if (!same) {
      bad <- bad + 1
      if (bad <= 5) {
        cat("MISMATCH", name, d, ": uniques", length(ref$uniques), "vs", length(got$uniques),
            " reads", sum(ref$uniques), "vs", sum(got$uniques),
            " names identical:", identical(names(ref$uniques), names(got$uniques)),
            " quals identical:", isTRUE(all.equal(unname(ref$quals), unname(got$quals), tolerance = 0)), "\n")
      }
    }
  }
}
cat("checked", 2 * length(stock_files), "derep objects;", bad, "mismatches\n")
quit(status = if (bad == 0 && setequal(stock_names, m4h_names)) 0 else 1)
