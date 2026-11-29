suppressMessages({library(Biostrings)})
source("ms_funcs.R")
for (seqs in list(c(r1="ANNGTA", r2="NNGTAC"), c(r1="ACGTAC", r2="ACGTAC"))) {
writeXStringSet(DNAStringSet(seqs), "e.fa")
fasta_positions <- lapply("e.fa", get_fasta_masked_positions)
merged <- Reduce(function(df1, df2) merge(df1, df2, by = "refid", all = TRUE), fasta_positions)
r <- try({merged$all_positions <- apply(merged[-which(names(merged) %in% "refid")], 1, function(x) unlist(x[!is.na(unlist(x))])); merged[, c("refid", "all_positions")]})
print(r)
}
