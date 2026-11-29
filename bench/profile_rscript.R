# Run an R script statement-by-statement, logging wall time per top-level statement. The
# target script is not modified.
#
# Usage: Rscript profile_rscript.R <out.tsv> <script.R> [script args...]
#
# Writes <out.tsv> with step, line, start/end epoch seconds, elapsed, and the statement text.
# Memory is sampled separately (see profile_dada_step.sh) and joined on the time windows, because
# macOS has no /proc peak-RSS counter that can be reset per statement.

argv <- commandArgs(trailingOnly = TRUE)
out_tsv <- argv[1]
script <- argv[2]
script_args <- argv[-(1:2)]

exprs <- parse(script, keep.source = TRUE)
srcrefs <- attr(exprs, "srcref")
now <- function() as.numeric(Sys.time())

cat("step\tline\tstart\tend\telapsed_s\tstatement\n", file = out_tsv)
for (i in seq_along(exprs)) {
  expr <- exprs[[i]]
  label <- gsub("\\s+", " ", paste(as.character(srcrefs[[i]]), collapse = " "))
  label <- gsub("\t", " ", substr(label, 1, 120))
  # argparse reads commandArgs() from base; hand it the script's args explicitly.
  if (grepl("parse_args\\(\\)", label)) expr <- quote(args <- parser$parse_args(script_args))
  t0 <- now()
  eval(expr, envir = globalenv())
  t1 <- now()
  cat(sprintf("%d\t%d\t%.3f\t%.3f\t%.2f\t%s\n", i, srcrefs[[i]][1], t0, t1, t1 - t0, label),
      file = out_tsv, append = TRUE)
  # PROFILE_OBJECTS=1: after each statement, log the largest objects in the global environment.
  if (nzchar(Sys.getenv("PROFILE_OBJECTS"))) {
    objs <- setdiff(ls(globalenv(), all.names = TRUE), c("exprs", "srcrefs", "expr"))
    sizes <- vapply(objs, function(o) as.numeric(object.size(get(o, globalenv()))), numeric(1))
    top <- head(sort(sizes, decreasing = TRUE), 4)
    cat(sprintf("[objects after line %d] %s\n", srcrefs[[i]][1],
                paste(sprintf("%s=%.0fMB", names(top), top / 2^20), collapse = " ")), file = stderr())
  }
}
