suppressMessages({library(Biostrings)})
source("ms_funcs.R")
mk <- function(f, seqs) writeXStringSet(DNAStringSet(seqs), f)
run <- function(files) {
  fasta_positions <- lapply(files, get_fasta_masked_positions)
  merged <- Reduce(function(df1, df2) merge(df1, df2, by = "refid", all = TRUE), fasta_positions)
  r <- try(apply(merged[-which(names(merged) %in% "refid")], 1, function(x) unlist(x[!is.na(unlist(x))])))
  str(r)
}
mk("a.fa", c(r1="ACNNNT", r2="ACGTAC", r3="NCGTAC")); mk("b.fa", c(r1="ACGTAC", r2="ANGTAC", r3="ACGTAC"))
run(c("a.fa","b.fa"))
mk("c.fa", c(r1="ACGTAN", r2="NCGTAC")); run(c("c.fa"))
mk("d.fa", c(r1="ACGTAC", r2="ACGTAC")); run(c("d.fa","d.fa"))
