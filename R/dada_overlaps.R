library(tidyverse)
library(dada2)
library(argparse)

parser <- ArgumentParser(prog = "DADA2 Workflow", description = "DADA2 workflow script")
parser$add_argument("--trimmed-path",
  type = "character",
  help = "Directories of per-amplicon primer-trimmed FASTQs (filtered here with filterAndTrim). twain no longer writes these; use --derep-dir", nargs = "+"
)
parser$add_argument("--derep-dir",
  type = "character",
  help = "Directory of twain demux --derep-dir output (reads already filtered and dereplicated); replaces --trimmed-path"
)
parser$add_argument("--sample-order",
  type = "character",
  help = "File listing sample names in the order to process them (default: sorted). learnErrors subsamples by position in this order."
)
parser$add_argument("--ampliconFILE", type = "character", required = TRUE)
parser$add_argument("--pool", type = "character", default = "pseudo")
parser$add_argument("--band-size", type = "integer", default = 16)
parser$add_argument("--omega-a", type = "double", default = 1e-120)
parser$add_argument("--concat-non-overlaps", action = "store_true")
parser$add_argument("--use-quals", type = "character", default = "false")
parser$add_argument("--maxEE", type = "integer", default = 3)
parser$add_argument("--max-mismatch", type = "integer", default = 0)
parser$add_argument("--self-consist", action = "store_true")
parser$add_argument("--omega-c", type = "double", default = 1e-40)
parser$add_argument("--cores", type = "integer", default = 1)
parser$add_argument("--priors-f", type = "character",
  help = "File of forward-read sequences (one per line) to use as dada() priors, e.g. a catalog from earlier runs")
parser$add_argument("--priors-r", type = "character",
  help = "File of reverse-read sequences (one per line) to use as dada() priors")
parser$add_argument("--save-denoised", type = "character",
  help = "Write the run's denoised forward and reverse sequences to <prefix>_F.txt / <prefix>_R.txt (for building a prior catalog)")
parser$add_argument("--save-errors", type = "character",
  help = "Save the learned error models to <prefix>_F.rds / <prefix>_R.rds")
parser$add_argument("--errors", type = "character",
  help = "Use error models saved with --save-errors (prefix) instead of learning them from this run")
parser$add_argument("--diag", type = "character",
  help = "Write diagnostics to <prefix>_denoised.tsv, <prefix>_merge.tsv (rejected pairs included), <prefix>_merged.tsv (before chimera removal) and <prefix>_bimera.tsv")
parser$add_argument("--seed", type = "integer",
  help = "Seed for learnErrors' random choice of inputs (default: unseeded, as in mad4hatter v1.0)")


args <- parser$parse_args()
print(args)

# --- m4h derep store (--derep-dir) -------------------------------------------------------
# twain demux writes, per sample, <sample>.derep.tsv (an index with one row per amplicon) and
# <sample>.derep.bin (one zlib block per amplicon; layout in src/store.rs). Inputs are
# kept as lightweight references and each block is loaded only by the worker that needs it, so
# memory stays bounded by the chunk being processed rather than the whole run.
read_store_index <- function(dir) {
  files <- list.files(dir, pattern = "\\.derep\\.tsv$", full.names = TRUE)
  if (length(files) == 0) stop("no *.derep.tsv files in ", dir)
  index <- do.call(rbind, lapply(files, function(f) {
    d <- read.delim(f, colClasses = c("character", rep("numeric", 11)))
    d$bin <- sub("\\.tsv$", ".bin", f)
    d
  }))
  index <- index[index$reads_out > 0, ]
  rownames(index) <- index$sample_name
  index
}

# Input references: sample names tagged with a read direction; `[` keeps them references.
store_refs <- function(names, direction) {
  structure(setNames(as.character(names), names), direction = direction, class = "store_refs")
}
`[.store_refs` <- function(x, i) store_refs(names(unclass(x))[i], attr(x, "direction"))

# twain >= pass1=5 keeps uniques with internal N (or other non-ACGT) bases in the store, because
# its own Pass 1 resolves them from the other mate. dada() rejects such sequences, so they are
# dropped here, as filterAndTrim(maxN = 0) would: every read pair with a non-ACGT base in either
# mate is removed, its count is subtracted from both mates' uniques, uniques left with no reads
# are removed, and pair indices are remapped. Surviving uniques keep their stored mean qualities
# (the store holds no per-read qualities to recompute them). The index's len_*/bases_* columns,
# used only to size chunks and pick learnErrors inputs, still count the dropped reads.
n_reported <- new.env()
drop_non_acgt <- function(name, counts_f, seqs_f, sums_f, lens_f, counts_r, seqs_r, sums_r, lens_r, pairs) {
  bad_pair <- grepl("[^ACGT]", seqs_f)[pairs$f] | grepl("[^ACGT]", seqs_r)[pairs$r]
  if (!any(bad_pair)) return(NULL)
  dropped <- pairs[bad_pair, ]
  pairs <- pairs[!bad_pair, ]
  # One mate's uniques after removing the dropped pairs' reads: drop emptied uniques, keep the
  # mean quality of the rest, restore derepFastq's decreasing-abundance order (stable), and
  # return the old-to-new index map (0 for a dropped unique).
  shrink <- function(counts, seqs, sums, lens, idx) {
    new <- counts - tabulate(rep.int(idx, dropped$count), length(counts))
    qs <- split(sums, rep.int(seq_along(lens), lens))
    qs <- Map(function(q, o, n) q / o * n, qs, counts, new)
    kept <- which(new > 0)
    kept <- kept[order(-new[kept])]
    map <- integer(length(counts))
    map[kept] <- seq_along(kept)
    list(counts = new[kept], seqs = seqs[kept], lens = lens[kept],
         sums = unlist(qs[kept], use.names = FALSE), map = map, removed = length(counts) - length(kept))
  }
  f <- shrink(counts_f, seqs_f, sums_f, lens_f, dropped$f)
  r <- shrink(counts_r, seqs_r, sums_r, lens_r, dropped$r)
  pairs$f <- f$map[pairs$f]
  pairs$r <- r$map[pairs$r]
  rownames(pairs) <- NULL
  if (is.null(n_reported[[name]])) {
    assign(name, TRUE, envir = n_reported)
    message(name, ": dropped ", f$removed, " F and ", r$removed, " R uniques and ",
            sum(dropped$count), " read pairs with non-ACGT bases")
    if (nrow(pairs) == 0) warning(name, ": no read pairs left after dropping non-ACGT uniques")
  }
  list(f = f, r = r, pairs = pairs)
}

# Decodes one amplicon's block: derep objects for both directions and the read-pair table.
# For a block with no non-ACGT bases, the uniques, their order and the mean quality matrix are
# identical to filterAndTrim + derepFastq on the same reads (quality sums are integer, divided
# once by the count).
load_block <- function(name) {
  row <- store_index[name, ]
  con <- file(row$bin, "rb")
  seek(con, row$offset)
  raw <- memDecompress(readBin(con, "raw", n = row$size), type = "gzip")
  close(con)
  block <- rawConnection(raw)
  on.exit(close(block))
  ints <- function(n) readBin(block, "integer", n = n, size = 4, endian = "little")
  h <- ints(5)
  counts_f <- ints(h[1]); lens_f <- ints(h[1]); counts_r <- ints(h[2]); lens_r <- ints(h[2])
  sums_f <- ints(h[4]); sums_r <- ints(h[5])
  pairs <- data.frame(f = ints(h[3]), r = ints(h[3]), count = ints(h[3]))
  seqs <- function(len, lens) {
    s <- rawToChar(readBin(block, "raw", n = len))
    ends <- cumsum(lens)
    substring(s, ends - lens + 1L, ends)
  }
  seqs_f <- seqs(h[4], lens_f)
  seqs_r <- seqs(h[5], lens_r)
  clean <- drop_non_acgt(name, counts_f, seqs_f, sums_f, lens_f, counts_r, seqs_r, sums_r, lens_r, pairs)
  if (!is.null(clean)) {
    counts_f <- clean$f$counts; seqs_f <- clean$f$seqs; lens_f <- clean$f$lens; sums_f <- clean$f$sums
    counts_r <- clean$r$counts; seqs_r <- clean$r$seqs; lens_r <- clean$r$lens; sums_r <- clean$r$sums
    pairs <- clean$pairs
  }
  make_derep <- function(counts, lens, sums, seqs) {
    quals <- matrix(NA_integer_, nrow = length(counts), ncol = max(lens), dimnames = list(seqs, NULL))
    quals[cbind(rep.int(seq_along(counts), lens), sequence(lens))] <- sums
    as(list(uniques = setNames(counts, seqs), quals = quals / counts, map = NULL), "derep")
  }
  list(
    F = make_derep(counts_f, lens_f, sums_f, seqs_f),
    R = make_derep(counts_r, lens_r, sums_r, seqs_r),
    pairs = pairs
  )
}

if (!is.null(args$derep_dir)) {
  store_index <- read_store_index(args$derep_dir)
  sample.names <- store_index$sample_name
  if (!is.null(args$sample_order)) {
    sample.names <- intersect(readLines(args$sample_order), sample.names)
  } else {
    sample.names <- sort(sample.names)
  }
  filtered_Fs <- store_refs(sample.names, "F")
  filtered_Rs <- store_refs(sample.names, "R")
} else {
  if (is.null(args$trimmed_path)) stop("one of --trimmed-path or --derep-dir is required")
  fnFs <- sort(list.files(path = args$trimmed_path, pattern = "_R1.fastq.gz", recursive = T, full.names = TRUE))
  fnRs <- sort(list.files(path = args$trimmed_path, pattern = "_R2.fastq.gz", recursive = T, full.names = TRUE))

  # Extract sample names, assuming filenames have format: SAMPLENAME_XXX.fastq
  sample.names <- sapply(strsplit(basename(fnFs), "_R1"), `[`, 1)
  print(sample.names)

  filtFs <- paste0(args$trimmed_path, "/filtered/", sample.names, "_F_filt.fastq.gz")
  filtRs <- paste0(args$trimmed_path, "/filtered/", sample.names, "_R_filt.fastq.gz")

  names(filtFs) <- sample.names
  names(filtRs) <- sample.names

  # This branch expects FASTQs that are already primer-trimmed (as cutadapt-based pipelines
  # wrote them); twain no longer writes per-amplicon FASTQs. trimLeft = 0 because twain ASVs are
  # full primer-to-primer inserts.
  out <- filterAndTrim(
    fnFs, filtFs, fnRs, filtRs,
    maxN = 0, maxEE = c(args$maxEE, args$maxEE), truncQ = c(5, 5), rm.phix = TRUE,
    compress = TRUE, multithread = args$cores,
    trimRight = c(0, 0), trimLeft = 0, minLen = 75, matchIDs = TRUE
  )

  filtered_Fs <- filtFs[out[, 2] > 0]
  filtered_Rs <- filtRs[out[, 2] > 0]
}

# --- parallel execution -----------------------------------------------------------------
# dada() is run on chunks of inputs in parallel. Every call below uses pool = FALSE, where each
# input is denoised independently, so how inputs are split doesn't change results. The only
# cross-input coupling (pseudo-pooling's refit and priors, learnErrors' refits) is reproduced
# explicitly between passes, which gives the same result as one call over all inputs.

# Materialises inputs as derep objects: store references are loaded, file paths dereplicated.
as_dereps <- function(fls) {
  if (inherits(fls, "store_refs")) {
    d <- attr(fls, "direction")
    lapply(setNames(nm = names(unclass(fls))), function(n) load_block(n)[[d]])
  } else if (is.character(fls)) {
    lapply(fls, derepFastq)
  } else {
    fls
  }
}

# Per-input cost: summed unique-sequence length (also what a loaded input's quality matrix scales
# with), or file size for FASTQ paths.
input_weights <- function(fls) {
  if (inherits(fls, "store_refs")) {
    store_index[names(unclass(fls)), if (attr(fls, "direction") == "F") "len_f" else "len_r"]
  } else if (is.character(fls)) {
    file.size(fls)
  } else {
    vapply(fls, function(d) sum(nchar(names(d$uniques))), numeric(1))
  }
}

# Splits input indices into `n` bins of similar total weight (largest first, into the lightest bin).
balanced_chunks <- function(weights, n) {
  bins <- integer(length(weights))
  load <- numeric(n)
  for (i in order(weights, decreasing = TRUE)) {
    b <- which.min(load)
    bins[i] <- b
    load[b] <- load[b] + weights[i]
  }
  unname(split(seq_along(weights), bins))
}

# Applies `f` to chunks of input indices in parallel; returns per-input results in input order.
# `f` must return a list named like its inputs. Chunks are at least 2 per core, and small enough
# that a chunk's loaded quality matrices (8 bytes per base) stay under `chunk_bytes`.
map_chunks <- function(input_names, weights, f, chunk_bytes = 256 * 2^20) {
  n <- max(2 * args$cores, ceiling(sum(weights) * 8 / chunk_bytes))
  chunks <- balanced_chunks(weights, min(length(weights), n))
  parts <- parallel::mclapply(chunks, f, mc.cores = args$cores, mc.preschedule = FALSE)
  failed <- vapply(parts, inherits, logical(1), "try-error")
  if (any(failed)) stop(parts[failed][[1]])
  unlist(parts, recursive = FALSE)[input_names]
}

# Runs dada() on some inputs and keeps only the result fields used below ($trans for refits,
# $clustering/$map/$sequence for priors, merging and the output). Each result otherwise also
# carries copies of the error matrices, options and per-unique p-values, which add up across
# tens of thousands of inputs.
dada_list <- function(fls, ...) {
  res <- dada(fls, ...)
  if (inherits(res, "dada")) res <- setNames(list(res), names(fls))
  lapply(res, function(d) {
    for (field in setdiff(names(d), c("trans", "clustering", "map", "sequence"))) d[[field]] <- NULL
    d
  })
}

dada_parallel <- function(fls, ...) {
  map_chunks(names(fls), input_weights(fls), function(i) dada_list(as_dereps(fls[i]), ...))
}

# learnErrors(randomize = TRUE), with each self-consistency round run in parallel.
# Same input selection (shuffle, then inputs until more than nbases bases), same rounds: the
# first with an all-ones error matrix and MAX_CLUST = 1, then loessErrfun refits from the summed
# transitions until the matrix repeats or MAX_CONSIST rounds have run. Returns the final error
# matrix, which is what dada() takes from learnErrors' result. The selected inputs total about
# nbases bases whatever the run size, so they are loaded once and reused across rounds.
learn_errors <- function(fls, nbases = 1e8, MAX_CONSIST = 10) {
  fls <- fls[sample(length(fls))]
  per_input <- if (inherits(fls, "store_refs")) {
    store_index[names(unclass(fls)), if (attr(fls, "direction") == "F") "bases_f" else "bases_r"]
  } else {
    fls <- as_dereps(fls)
    vapply(fls, function(d) sum(d$uniques * nchar(names(d$uniques))), numeric(1))
  }
  bases <- cumsum(per_input)
  n <- min(which(bases > nbases), length(fls))
  drps <- as_dereps(fls[seq_len(n)])
  cat(bases[n], "total bases in", sum(vapply(drps, function(d) sum(d$uniques), numeric(1))),
      "reads from", n, "samples will be used for learning the error rates.\n")

  err <- NULL
  initialize <- TRUE
  errs <- list()
  nconsist <- 0
  repeat {
    if (nconsist > 0) errs[[nconsist]] <- err
    res <- dada_parallel(drps,
      err = if (initialize) matrix(1, nrow = 16, ncol = 41) else err,
      selfConsist = FALSE, pool = FALSE, multithread = FALSE, verbose = FALSE,
      OMEGA_C = 0, MAX_CLUST = if (initialize) 1 else 0
    )
    err <- tryCatch(suppressWarnings(loessErrfun(dada2:::accumulateTrans(lapply(res, `[[`, "trans")))),
      error = function(e) NULL
    )
    getErrors(err, enforce = TRUE)
    if (initialize) {
      initialize <- FALSE
      err[c(1, 6, 11, 16), ] <- 1.0
    }
    if (any(sapply(errs, identical, err)) || nconsist >= MAX_CONSIST) break
    nconsist <- nconsist + 1
  }
  err
}

if (!is.null(args$errors)) {
  errF <- readRDS(paste0(args$errors, "_F.rds"))
  errR <- readRDS(paste0(args$errors, "_R.rds"))
} else {
  if (!is.null(args$seed)) set.seed(args$seed)
  errF <- learn_errors(filtered_Fs)
  errR <- learn_errors(filtered_Rs)
}
if (!is.null(args$save_errors)) {
  saveRDS(errF, paste0(args$save_errors, "_F.rds"))
  saveRDS(errR, paste0(args$save_errors, "_R.rds"))
}


pool <- switch(args$pool,
  "true" = TRUE,
  "false" = FALSE,
  "pseudo" = "pseudo"
)

# Optional user-supplied priors (one sequence per line), applied in every pass like dada()'s
# own `priors` argument.
read_priors <- function(path) if (is.null(path)) character(0) else unique(readLines(path))

denoise <- function(fls, err, catalog = character(0)) {
  run <- function(err, priors = character(0)) {
    dada_parallel(fls, err = err, priors = c(catalog, priors), selfConsist = FALSE, pool = FALSE,
      multithread = FALSE, verbose = FALSE, BAND_SIZE = args$band_size, OMEGA_A = args$omega_a)
  }
  if (identical(pool, FALSE)) return(run(err))

  # pool = "pseudo": pass 1, then the global refit and priors dada() computes internally.
  pass1 <- run(err)
  err2 <- loessErrfun(dada2:::accumulateTrans(lapply(pass1, `[[`, "trans")))
  st <- makeSequenceTable(lapply(pass1, `[[`, "clustering"))
  priors <- colnames(st)[colSums(st > 0) >= 2]
  rm(pass1, st)
  run(err2, priors)
}

split_inputs <- !args$self_consist && (identical(pool, FALSE) || identical(pool, "pseudo"))
if (split_inputs) {
  dadaFs <- denoise(filtered_Fs, errF, read_priors(args$priors_f))
  dadaRs <- denoise(filtered_Rs, errR, read_priors(args$priors_r))
} else {
  # pool = TRUE pools across all inputs, amplicons included, so it can't be split.
  dadaFs <- dada(as_dereps(filtered_Fs), err = errF, selfConsist = args$self_consist, multithread = args$cores, verbose = FALSE, pool = pool, BAND_SIZE = args$band_size, OMEGA_A = args$omega_a)
  dadaRs <- dada(as_dereps(filtered_Rs), err = errR, selfConsist = args$self_consist, multithread = args$cores, verbose = FALSE, pool = pool, BAND_SIZE = args$band_size, OMEGA_A = args$omega_a)
}

if (!is.null(args$save_denoised)) {
  denoised <- function(ds) sort(unique(unlist(lapply(ds, function(d) d$clustering$sequence[d$clustering$abundance > 0]))))
  writeLines(denoised(dadaFs), paste0(args$save_denoised, "_F.txt"))
  writeLines(denoised(dadaRs), paste0(args$save_denoised, "_R.txt"))
}

if (!is.null(args$diag)) {
  clusters_tsv <- function(ds, dir) do.call(rbind, lapply(names(ds), function(n) {
    cl <- ds[[n]]$clustering
    if (nrow(cl) == 0) return(NULL)
    data.frame(input = n, dir = dir, cluster = seq_len(nrow(cl)), sequence = cl$sequence, abundance = cl$abundance,
      birth_from = cl$birth_from, birth_pval = cl$birth_pval, birth_fold = cl$birth_fold, birth_ham = cl$birth_ham)
  }))
  write.table(rbind(clusters_tsv(dadaFs, "F"), clusters_tsv(dadaRs, "R")), paste0(args$diag, "_denoised.tsv"),
    sep = "\t", quote = FALSE, row.names = FALSE)
}

# mergePairs for one input, from the store's read-pair table instead of per-read maps. Same
# algorithm and output as dada2 1.28's mergePairs (R/paired.R): distinct (forward, reverse)
# cluster pairs in first-appearance order, aligned or concatenated, with abundance from a
# table() of read pairs indexed by cluster number. Mapping the distinct unique-sequence pairs
# (listed in first-appearance order) through dada's $map preserves the clusters' first-appearance
# order, and weighting by pair counts gives the same table as one row per read.
merge_one <- function(dadaF, dadaR, pairs, minOverlap, maxMismatch, justConcatenate, trimOverhang, verbose) {
  rF <- dadaF$map[pairs$f]
  rR <- dadaR$map[pairs$r]
  pairdf <- data.frame(sequence = "", abundance = 0, forward = rF, reverse = rR)
  ups <- unique(pairdf)
  ups <- ups[!is.na(ups$forward) & !is.na(ups$reverse), ]
  if (nrow(ups) == 0) {
    outnames <- c("sequence", "abundance", "forward", "reverse",
                  "nmatch", "nmismatch", "nindel", "prefer", "accept")
    ups <- data.frame(matrix(ncol = length(outnames), nrow = 0))
    names(ups) <- outnames
    if (verbose) {
      message("No paired-reads (in ZERO unique pairings) successfully merged out of ", sum(pairs$count), " pairings) input.")
    }
    return(ups)
  }
  Funqseq <- unname(as.character(dadaF$clustering$sequence[ups$forward]))
  Runqseq <- rc(unname(as.character(dadaR$clustering$sequence[ups$reverse])))
  if (justConcatenate) {
    ups$sequence <- mapply(function(x, y) paste0(x, "NNNNNNNNNN", y), Funqseq, Runqseq, SIMPLIFY = FALSE)
    ups$nmatch <- 0
    ups$nmismatch <- 0
    ups$nindel <- 0
    ups$prefer <- NA
    ups$accept <- TRUE
  } else {
    tmp <- getDadaOpt(c("MATCH", "MISMATCH", "GAP_PENALTY"))
    if (maxMismatch == 0) {
      setDadaOpt(MATCH = 1L, MISMATCH = -64L, GAP_PENALTY = -64L)
    } else {
      setDadaOpt(MATCH = 1L, MISMATCH = -8L, GAP_PENALTY = -8L)
    }
    alvecs <- mapply(function(x, y) nwalign(x, y, band = -1), Funqseq, Runqseq, SIMPLIFY = FALSE)
    setDadaOpt(tmp)
    outs <- t(sapply(alvecs, function(x) dada2:::C_eval_pair(x[1], x[2])))
    ups$nmatch <- outs[, 1]
    ups$nmismatch <- outs[, 2]
    ups$nindel <- outs[, 3]
    ups$prefer <- 1 + (dadaR$clustering$n0[ups$reverse] > dadaF$clustering$n0[ups$forward])
    ups$accept <- (ups$nmatch >= minOverlap) & ((ups$nmismatch + ups$nindel) <= maxMismatch)
    ups$sequence <- mapply(dada2:::C_pair_consensus, sapply(alvecs, `[`, 1), sapply(alvecs, `[`, 2), ups$prefer, trimOverhang)
  }
  # table(forward, reverse) over reads: levels are the cluster numbers present, and mergePairs
  # indexes the table by cluster number (position), so build it the same way.
  levels_f <- sort(unique(rF[!is.na(rF)]))
  levels_r <- sort(unique(rR[!is.na(rR)]))
  both <- !is.na(rF) & !is.na(rR)
  tab <- matrix(0L, nrow = length(levels_f), ncol = length(levels_r))
  cell <- match(rF[both], levels_f) + (match(rR[both], levels_r) - 1L) * length(levels_f)
  sums <- tapply(pairs$count[both], cell, sum)
  tab[as.integer(names(sums))] <- as.integer(sums)
  ups$abundance <- tab[cbind(ups$forward, ups$reverse)]
  ups$sequence[!ups$accept] <- ""
  ups <- ups[order(ups$abundance, decreasing = TRUE), ]
  rownames(ups) <- NULL
  if (verbose) {
    message(sum(ups$abundance[ups$accept]), " paired-reads (in ", sum(ups$accept), " unique pairings) successfully merged out of ", sum(ups$abundance), " (in ", nrow(ups), " pairings) input.")
  }
  all_pairs <- ups
  ups <- ups[ups$accept, ]
  if (!is.null(args$diag)) attr(ups, "all_pairs") <- all_pairs[, c("forward", "reverse", "abundance", "nmatch", "nmismatch", "nindel", "accept")]
  if (any(duplicated(ups$sequence))) {
    message("Duplicate sequences in merged output.")
  }
  ups
}

# mergePairs in parallel. Merging is independent per input. Always returns a list named by
# input: mergePairs() itself returns a bare data.frame for a single input, which mad4hatter v1.0
# then lost when combining the two merge branches (the run crashed in makeSequenceTable).
merge_pairs <- function(dadaF, derepF, dadaR, derepR, minOverlap = 12, maxMismatch = 0,
                        justConcatenate = FALSE, trimOverhang = FALSE, verbose = FALSE) {
  if (!inherits(derepF, "store_refs")) {
    m <- mergePairs(dadaF, derepF, dadaR, derepR, minOverlap = minOverlap, maxMismatch = maxMismatch,
      justConcatenate = justConcatenate, trimOverhang = trimOverhang, verbose = verbose)
    return(if (is.data.frame(m)) setNames(list(m), names(dadaF)) else m)
  }
  if (length(dadaF) == 0) return(list())
  merged <- map_chunks(names(dadaF), store_index[names(dadaF), "n_pairs"], function(i) {
    lapply(setNames(nm = names(dadaF)[i]), function(name) {
      merge_one(dadaF[[name]], dadaR[[name]], load_block(name)$pairs,
        minOverlap, maxMismatch, justConcatenate, trimOverhang, verbose)
    })
  })
  merged
}

if (args$concat_non_overlaps) {
  amplicon.info <- data.frame(
    names = sapply(strsplit(names(dadaFs), "_trimmed"), "[", 1)
  )

  #TODO: come back to this to remove dependency on format of target name
  amplicon.info <- amplicon.info %>%
    mutate(names = sapply(str_split(names, "_S(\\d+)"), head, 1)) %>%
    mutate(target_id = unlist(lapply(str_split(names, "_"), function(x) {
      paste(x[1:3], collapse = "_")
    }))) %>%
    inner_join(
      read.table(args$ampliconFILE, header = T) %>%
        mutate(insert_length = insert_end - insert_start) %>%
        select(target_name, insert_length),
      by = c("target_id"="target_name")
    ) %>%
    select(target_id, insert_length) %>%
    mutate(
      # Mean denoised sequence length per input, forward plus reverse.
      sum.mean.length.reads = vapply(dadaFs, function(d) mean(nchar(d$sequence)), numeric(1)) +
        vapply(dadaRs, function(d) mean(nchar(d$sequence)), numeric(1))
    )

  rownames(amplicon.info) <- names(dadaFs)
  # Read pairs are merged on their overlap when the insert is more than 10 bp shorter than the two
  # reads together, and concatenated otherwise. An input with no sequences in one direction has an
  # undefined (NaN) mean and nothing to pair; it goes to the overlap branch, which returns an empty
  # table for it. (mad4hatter v1.0 dropped such inputs from both branches and crashed.)
  short_insert <- (amplicon.info$insert_length + 10) < amplicon.info$sum.mean.length.reads
  overlap <- names(dadaFs) %in% rownames(amplicon.info)[short_insert | is.na(short_insert)]
  mergers.overlap <- merge_pairs(dadaFs[overlap], filtered_Fs[overlap], dadaRs[overlap], filtered_Rs[overlap],
    verbose = TRUE,
    justConcatenate = FALSE,
    trimOverhang = TRUE,
    minOverlap = 10,
    maxMismatch = args$max_mismatch
  )

  mergers.no.overlap <- merge_pairs(dadaFs[!overlap], filtered_Fs[!overlap], dadaRs[!overlap], filtered_Rs[!overlap],
    verbose = TRUE,
    justConcatenate = TRUE
  )


  mergers <- c(mergers.overlap, mergers.no.overlap)[names(dadaFs)]
} else {
  mergers <- merge_pairs(dadaFs,
    filtered_Fs,
    dadaRs,
    filtered_Rs,
    verbose = TRUE,
    justConcatenate = FALSE,
    trimOverhang = TRUE,
    minOverlap = 10,
    maxMismatch = args$max_mismatch
  )
}

if (!is.null(args$diag)) {
  merge_tsv <- do.call(rbind, lapply(names(mergers), function(n) {
    a <- attr(mergers[[n]], "all_pairs")
    if (is.null(a) || nrow(a) == 0) return(NULL)
    cbind(input = n, a)
  }))
  write.table(merge_tsv, paste0(args$diag, "_merge.tsv"), sep = "\t", quote = FALSE, row.names = FALSE)
  merged_tsv <- do.call(rbind, lapply(names(mergers), function(n) {
    m <- mergers[[n]]
    if (nrow(m) == 0) return(NULL)
    data.frame(input = n, sequence = unlist(m$sequence), abundance = m$abundance)
  }))
  write.table(merged_tsv, paste0(args$diag, "_merged.tsv"), sep = "\t", quote = FALSE, row.names = FALSE)
}

rm(dadaFs, dadaRs)

# Consensus chimera removal and the long (sample, asv, reads) table the output is built from,
# without the dense samples x sequences table. That table is almost entirely zeros, since a
# sample-amplicon row only holds its own amplicon's sequences, and on a full run it reaches tens of
# thousands of rows by ~10k columns, in several copies. Gives the same rows, in the same order, as
#   makeSequenceTable(mergers) |> removeBimeraDenovo(method = "consensus") |> as.data.frame()
#   |> pivot_longer(<sequence columns>, values_drop_na = TRUE)   (zeros set to NA first)
# isBimeraDenovoTable only compares sequences within a row and combines rows where a sequence is
# present, so it is run separately on each connected block of rows and sequences.
nonchimeric_long <- function(mergers) {
  unqs <- lapply(mergers, getUniques)
  row <- rep.int(seq_along(unqs), lengths(unqs))
  seqs <- unlist(lapply(unqs, names), use.names = FALSE)
  counts <- unlist(unqs, use.names = FALSE)
  cols <- unique(seqs)
  col <- match(seqs, cols)

  # makeSequenceTable's column order: first appearance, then (stably) decreasing total abundance.
  col_rank <- integer(length(cols))
  col_rank[order(as.vector(rowsum(as.numeric(counts), col)), decreasing = TRUE)] <- seq_along(cols)
  by_rank <- cols[order(col_rank)]

  # Connected blocks: propagate the smallest column label through shared rows until stable.
  label <- seq_along(cols)
  repeat {
    row_min <- ave(label[col], row, FUN = min)
    new_label <- pmin(label, as.vector(tapply(row_min, col, min)))
    if (identical(new_label, label)) break
    label <- new_label
  }
  blocks <- split(seq_along(col), label[col])
  bim_parts <- parallel::mclapply(blocks, function(e) {
    rows <- sort(unique(row[e]))
    ranks <- sort(unique(col_rank[col[e]]))
    m <- matrix(0L, nrow = length(rows), ncol = length(ranks), dimnames = list(NULL, by_rank[ranks]))
    m[cbind(match(row[e], rows), match(col_rank[col[e]], ranks))] <- counts[e]
    isBimeraDenovoTable(m)
  }, mc.cores = args$cores)
  failed <- vapply(bim_parts, inherits, logical(1), "try-error")
  if (any(failed)) stop(bim_parts[failed][[1]])
  bim <- unlist(unname(bim_parts))
  message("Identified ", sum(bim), " bimeras out of ", length(bim), " input sequences.")
  if (!is.null(args$diag)) {
    write.table(data.frame(sequence = names(bim), bimera = bim), paste0(args$diag, "_bimera.tsv"),
      sep = "\t", quote = FALSE, row.names = FALSE)
  }

  keep <- !bim[seqs]
  ord <- order(row[keep], col_rank[col[keep]])
  tibble(
    sample = names(unqs)[row[keep][ord]],
    asv = seqs[keep][ord],
    reads = counts[keep][ord]
  )
}

### Create clusters output file with quality control

seqtab.nochim.df <- nonchimeric_long(mergers)

amplicon.table <- read.table(args$ampliconFILE, header = TRUE, sep = "\t")

# find amplicons (use to select)
pat <- paste(amplicon.table$target_name, collapse = "|") # find amplicons specified in amplicon table

# create regex to extract sampleID (to be used with remove)
pat.sampleID <- paste(sprintf("^%s_", amplicon.table$target_name), collapse = "|") # find amplicons specified in amplicon table (with _)
pat.sampleID <- paste(c(pat.sampleID, "_trimmed_merged.fastq.gz$"), collapse = "|") # remove _trimmed from end

seqtab.nochim.df <- seqtab.nochim.df %>%
  mutate(locus = str_extract(sample, pat)) %>%
  mutate(sampleID = str_remove_all(sample, pat.sampleID)) %>%
  select(sampleID, locus, asv, reads)

allele_sequences <- seqtab.nochim.df %>%
  dplyr::select(locus, asv) %>%
  dplyr::distinct() %>%
  dplyr::group_by(locus) %>%
  dplyr::mutate(allele = seq(1, dplyr::n())) %>%
  dplyr::ungroup() %>%
  dplyr::mutate(allele = paste0(locus, ".", allele)) %>%
  dplyr::rename(sequence = asv)

allele.data <- seqtab.nochim.df %>%
  mutate(sampleID = str_remove_all(sampleID, pat = "_trimmed")) %>%
  left_join(allele_sequences %>% select(-locus), by = c("asv" = "sequence")) %>%
  group_by(sampleID, locus) %>%
  mutate(norm.reads.locus = reads / sum(reads)) %>%
  mutate(n.alleles = n()) %>%
  ungroup()

write.table(allele.data, file = "dada2.clusters.txt", quote = FALSE, sep = "\t", col.names = TRUE, row.names = FALSE)
