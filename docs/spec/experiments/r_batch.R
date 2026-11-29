suppressPackageStartupMessages({library(Biostrings); library(stringr)})
args <- commandArgs(TRUE)
x <- read.table(args[1], colClasses = "character", col.names = c("p", "s"))
sigma <- nucleotideSubstitutionMatrix(match = 2, mismatch = -1, baseOnly = TRUE)
out <- vapply(seq_len(nrow(x)), function(k) {
  aln <- pairwiseAlignment(DNAStringSet(x$p[k]), x$s[k], substitutionMatrix = sigma,
                           gapOpening = -8, gapExtension = -5, scoreOnly = FALSE)
  patt <- as.character(c(alignedPattern(aln), alignedSubject(aln)))
  paste(x$p[k], x$s[k], patt[1], patt[2], score(aln), sep = "\t")
}, "")
writeLines(out, args[2])
