#!/usr/bin/env Rscript
# Score DADA2 1.28 and twain outputs on the DADA2 (2016) mock communities
# using the exact reference-matching and BLAST classification rules from
# Callahan et al. (2016) Balanced_Final.Rmd / Extreme_Final.Rmd.
#
# Usage:
#   Rscript score.R <balanced|extreme> <work_dir> <sdr_dir>

suppressPackageStartupMessages({
  library(dada2)
  library(ShortRead)
})

args <- commandArgs(trailingOnly = TRUE)
if (length(args) < 3) {
  stop("Usage: score.R <balanced|extreme> <work_dir> <sdr_dir>")
}
dataset <- tolower(args[1])
work_dir <- args[2]
sdr_dir <- args[3]

if (dataset == "balanced") {
  ref_fa <- file.path(sdr_dir, "BalancedRefSeqs.fasta")
  blast_txt <- file.path(sdr_dir, "unqsM_bal_blast.txt")
} else if (dataset == "extreme") {
  ref_fa <- file.path(sdr_dir, "ExtremeRefSeqs.fasta")
  blast_txt <- file.path(sdr_dir, "unqsM_ex_blast.txt")
} else {
  stop("Unknown dataset: ", dataset)
}

ref <- readFasta(ref_fa)
ref_seqs <- as.character(sread(ref))
ref_strains <- as.character(id(ref))

# Exact evalDist from Balanced_Final.Rmd / Extreme_Final.Rmd
# Fast path: exact substring match => distance 0; otherwise nweval(band=-1)
eval_dist_one <- function(query, ref_vec) {
  exact <- grepl(query, ref_vec, fixed = TRUE)
  if (any(exact)) {
    # All exact matches get 0; non-matching refs get >= 1 (we only need min dist and ==0 mask)
    # Only compute exact distance to non-exact refs? Not needed since refdist==0 already!
    res <- ifelse(exact, 0L, 999L)
    return(res)
  }
  vapply(ref_vec, function(r) {
    mmi <- dada2:::nweval(query, r, band = -1)
    rval <- mmi[[2]] + mmi[[3]]
    if (sum(mmi) < nchar(query)) {
      rval <- rval + nchar(query) - sum(mmi)
    }
    as.integer(rval)
  }, integer(1))
}

# Load paper's precomputed nt BLAST table (seqid = paste0("sq", sequence))
bb <- read.table(
  blast_txt, comment.char = "#",
  col.names = c("seqid", "subject", "identity", "coverage", "mismatches", "gaps",
                "seq_start", "seq_end", "sub_start", "sub_end", "e", "score"),
  stringsAsFactors = FALSE
)
extra_blast_txt <- file.path(work_dir, "ncbi_blast_extra.tsv")
if (file.exists(extra_blast_txt) && file.info(extra_blast_txt)$size > 0) {
  bb_extra <- read.table(
    extra_blast_txt, comment.char = "#", sep = "\t",
    col.names = c("seqid", "subject", "identity", "coverage", "mismatches", "gaps",
                  "seq_start", "seq_end", "sub_start", "sub_end", "e", "score"),
    stringsAsFactors = FALSE
  )
  bb <- rbind(bb, bb_extra)
}
blasted_seqs <- unique(sub("^sq", "", bb$seqid))

# Precompute Exact (100% full-length) and One-Off sets from BLAST table
bb$seq <- sub("^sq", "", bb$seqid)
bb$qlen <- nchar(bb$seq)
blast_exact_set <- unique(bb$seq[bb$identity == 100 & bb$coverage == bb$qlen])

bb_full <- bb[bb$coverage == bb$qlen, ]
max_id <- tapply(bb_full$identity, bb_full$seq, max)
oo_full <- names(max_id)[max_id < 100 & abs(max_id - 100.0 * (nchar(names(max_id)) - 1) / nchar(names(max_id))) < 0.01]
oo_len1 <- unique(bb$seq[bb$coverage == bb$qlen - 1 & bb$identity == 100])
blast_oo_set <- setdiff(unique(c(oo_full, oo_len1)), blast_exact_set)

timing_df <- read.table(file.path(work_dir, "dada2_timing.tsv"), header = TRUE, sep = "\t")
total_filtered_reads <- timing_df$reads_filtered[1]

# Read a method's sequence table (sequence, abundance)
read_dada_tsv <- function(path) {
  df <- read.table(path, header = TRUE, sep = "\t", stringsAsFactors = FALSE)
  df[df$abundance > 0, c("sequence", "abundance"), drop = FALSE]
}

read_twain_calls <- function(path, drop_chimera_flag = FALSE, drop_lowconf_flag = FALSE, run_bimera = FALSE, collapse = FALSE) {
  df <- read.table(path, header = TRUE, sep = "\t", stringsAsFactors = FALSE, quote = "", comment.char = "")
  if (nrow(df) == 0) return(data.frame(sequence = character(0), abundance = integer(0)))
  if (drop_chimera_flag) {
    has_chim <- grepl("(^|;)chimera($|;)", df$flags)
    df <- df[!has_chim, , drop = FALSE]
  }
  if (drop_lowconf_flag) {
    has_lc <- grepl("(^|;)low_confidence($|;)", df$flags)
    df <- df[!has_lc, , drop = FALSE]
  }
  out <- data.frame(sequence = df$asv, abundance = as.integer(df$reads), stringsAsFactors = FALSE)
  if (nrow(out) == 0) return(out)
  if (run_bimera && nrow(out) > 1) {
    mat <- matrix(out$abundance, nrow = 1)
    colnames(mat) <- out$sequence
    bim <- isBimeraDenovo(mat, allowOneOff = TRUE, verbose = FALSE)
    out <- out[!bim, , drop = FALSE]
  }
  if (collapse && nrow(out) > 1) {
    mat <- matrix(out$abundance, nrow = 1)
    colnames(mat) <- out$sequence
    col <- collapseNoMismatch(mat)
    out <- data.frame(sequence = colnames(col), abundance = as.integer(col[1, ]), stringsAsFactors = FALSE)
  }
  out
}

# Precompute evalDist in parallel across all unique sequences seen in any method
dist_cache <- new.env(hash = TRUE, parent = emptyenv())
precompute_dists <- function(all_seqs, cores = 6L) {
  uniq <- unique(all_seqs)
  if (length(uniq) == 0) return(invisible(NULL))
  res <- parallel::mclapply(uniq, eval_dist_one, ref_vec = ref_seqs, mc.cores = cores)
  for (i in seq_along(uniq)) {
    assign(uniq[i], res[[i]], envir = dist_cache)
  }
}
get_ref_dists <- function(seq) {
  if (!exists(seq, envir = dist_cache, inherits = FALSE)) {
    assign(seq, eval_dist_one(seq, ref_seqs), envir = dist_cache)
  }
  get(seq, envir = dist_cache, inherits = FALSE)
}

score_method <- function(name, df) {
  if (nrow(df) == 0) {
    return(list(
      summary = data.frame(
        Method = name, ReadsPct = 0, Total = 0, Reference = 0, Exact = 0,
        OneOff = 0, Other = 0, UnblastedOther = 0, Strains = 0,
        NonRefReads = 0, OneOffReads = 0, stringsAsFactors = FALSE
      ),
      detail = df,
      strains_found = character(0)
    ))
  }
  dmat <- do.call(rbind, lapply(df$sequence, get_ref_dists))
  refdist <- apply(dmat, 1, min)
  hit <- vapply(df$sequence, function(q) {
    q %in% blast_exact_set ||
      (length(blast_exact_set) > 0 && (any(grepl(q, blast_exact_set, fixed = TRUE)) ||
       any(vapply(blast_exact_set, function(e) grepl(e, q, fixed = TRUE), logical(1)))))
  }, logical(1))
  oo <- df$sequence %in% blast_oo_set
  in_blast <- df$sequence %in% blasted_seqs

  acc <- rep("Other", nrow(df))
  acc[hit] <- "Exact"
  acc[oo] <- "One Off"
  acc[refdist == 0] <- "Reference"
  acc[refdist == 1] <- "One Off"

  # Distinct strains with at least one exact match (refdist == 0)
  matched_ref_cols <- colSums(dmat == 0) > 0
  strains_found <- sort(unique(ref_strains[matched_ref_cols]))

  df$refdist <- refdist
  df$Accuracy <- acc
  df$in_2016_blast <- in_blast

  unblasted_other <- sum(acc == "Other" & !in_blast)
  nonref_reads <- sum(df$abundance[acc %in% c("One Off", "Other")])
  oo_reads <- sum(df$abundance[acc == "One Off"])

  list(
    summary = data.frame(
      Method = name,
      ReadsPct = round(100 * sum(df$abundance) / total_filtered_reads, 2),
      Total = nrow(df),
      Reference = sum(acc == "Reference"),
      Exact = sum(acc == "Exact"),
      OneOff = sum(acc == "One Off"),
      Other = sum(acc == "Other"),
      UnblastedOther = unblasted_other,
      Strains = length(strains_found),
      NonRefReads = nonref_reads,
      OneOffReads = oo_reads,
      stringsAsFactors = FALSE
    ),
    detail = df,
    strains_found = strains_found
  )
}

methods <- list(
  "DADA2_1.28 (learnErrors, nochim_FR)" = read_dada_tsv(file.path(work_dir, "dada2_128_merged_nochim_fr.tsv")),
  "DADA2_1.28 (learnErrors, nochim_M)"  = read_dada_tsv(file.path(work_dir, "dada2_128_merged_nochim_m.tsv")),
  "DADA2_1.28 (selfConsist, nochim_FR)" = read_dada_tsv(file.path(work_dir, "dada2_128_selfconsist_nochim_fr.tsv"))
)

tp_configs <- c(
  "tp_default_mr2",
  "tp_default_mr3",
  "tp_nojack_mr2",
  "tp_nojack_mr3"
)

for (cfg in tp_configs) {
  p <- file.path(work_dir, cfg, "calls.tsv")
  if (file.exists(p)) {
    methods[[paste0(cfg, " [!chimera]")]]           <- read_twain_calls(p, TRUE,  FALSE, FALSE, TRUE)
    methods[[paste0(cfg, " [!chimera&!lowconf]")]]  <- read_twain_calls(p, TRUE,  TRUE,  FALSE, TRUE)
    methods[[paste0(cfg, " [isBimera]")]]           <- read_twain_calls(p, FALSE, FALSE, TRUE,  TRUE)
  }
}

all_unique_seqs <- unique(unlist(lapply(methods, function(x) x$sequence)))
precompute_dists(all_unique_seqs, cores = 6L)

results <- lapply(names(methods), function(nm) score_method(nm, methods[[nm]]))
names(results) <- names(methods)

summary_df <- do.call(rbind, lapply(results, `[[`, "summary"))
cat(sprintf("\n=== %s BENCHMARK SUMMARY (filtered paired reads = %d, total ref strains = %d) ===\n",
            toupper(dataset), total_filtered_reads, length(unique(ref_strains))))
print(summary_df, row.names = FALSE, right = FALSE)

write.table(summary_df, file.path(work_dir, "benchmark_summary.tsv"), sep = "\t", row.names = FALSE, quote = FALSE)

# Print detailed diagnostics for missed strains and non-Reference/non-Exact calls
all_strains <- sort(unique(ref_strains))
cat("\n=== STRAIN RECOVERY DIFFS (vs DADA2_1.28 learnErrors nochim_FR) ===\n")
dada_strains <- results[["DADA2_1.28 (learnErrors, nochim_FR)"]]$strains_found
cat(sprintf("DADA2_1.28 found %d/%d strains; missed: %s\n",
            length(dada_strains), length(all_strains),
            paste(setdiff(all_strains, dada_strains), collapse = ", ")))

for (nm in names(results)) {
  if (!grepl("^tp_.*(\\[!chimera\\]|\\[isBimera\\])$", nm)) next
  s <- results[[nm]]$strains_found
  gained <- setdiff(s, dada_strains)
  lost <- setdiff(dada_strains, s)
  cat(sprintf("  %-36s: %d/%d | +gained(%d): %s | -lost(%d): %s\n",
              nm, length(s), length(all_strains),
              length(gained), paste(gained, collapse = ", "),
              length(lost), paste(lost, collapse = ", ")))
}

# Save spurious / unblasted sequences for inspection
for (nm in names(results)) {
  det <- results[[nm]]$detail
  sp <- det[det$Accuracy %in% c("One Off", "Other"), , drop = FALSE]
  if (nrow(sp) > 0 && grepl("isBimera|!chimera|learnErrors, nochim_FR", nm)) {
    safe_nm <- gsub("[^A-Za-z0-9_.-]+", "_", nm)
    write.table(sp, file.path(work_dir, paste0("spurious_", safe_nm, ".tsv")),
                sep = "\t", row.names = FALSE, quote = FALSE)
  }
}

# For Extreme, also report strain recovery by Supplementary Table 2 dilution tier
if (dataset == "extreme") {
  tier_map <- c(
    "Bacteroides ovatus" = "1e0",
    "Bacteroides vulgatus" = "1e0",
    "Bacteroides cellulosilyticus DSM 14838" = "1e-1",
    "Clostridium xylanovorans" = "1e-1",
    "Parabacteroides distasonis JCM 13401" = "1e-1",
    "Bacteroides uniformis" = "1e-2",
    "Clostridium cocleatum" = "1e-2",
    "Coprococcus comes ATCC 27758" = "1e-2",
    "Parabacteroides merdae" = "1e-2",
    "Bacteroides fragilis" = "1e-3",
    "Bacteroides thetaiotaomicron" = "1e-3",
    "Clostridium celatum JCM 1394" = "1e-3",
    "Roseburia inulinivorans DSM 16841" = "1e-3",
    "Bacteroides massiliensis" = "1e-4",
    "Eubacterium rectale DSM 17629" = "1e-4",
    "Paraprevotella clara YIT 11840" = "1e-4",
    "Roseburia intestinalis L1-82" = "1e-4",
    "Bacteroides eggerthii 1_2_48FAA" = "1e-5",
    "Barnesiella intestinihominis" = "1e-5",
    "Clostridium methylpentosum DSM 5476" = "1e-5",
    "Clostridium phytofermentans ISDg" = "1e-5",
    "Howardella ureilytica" = "1e-5",
    "Parabacteroides distasonis JCM 13400" = "1e-5",
    "Parabacteroides sp. D13" = "1e-5",
    "Prevotella buccalis" = "1e-5",
    "Prevotella copri DSM 18205" = "1e-5",
    "Ruminococcus gnavus ATCC 29149" = "1e-5"
  )
  tiers <- c("1e0", "1e-1", "1e-2", "1e-3", "1e-4", "1e-5")
  tier_totals <- table(factor(tier_map, levels = tiers))
  rows <- lapply(names(results), function(nm) {
    found <- results[[nm]]$strains_found
    cnts <- vapply(tiers, function(t) {
      ts <- names(tier_map)[tier_map == t]
      sprintf("%d/%d", sum(ts %in% found), length(ts))
    }, character(1))
    as.data.frame(as.list(c(Method = nm, cnts, Total = sprintf("%d/27", length(found)))), stringsAsFactors = FALSE)
  })
  tier_df <- do.call(rbind, rows)
  cat("\n=== EXTREME RECOVERY BY DILUTION TIER (Supp. Table 2) ===\n")
  print(tier_df, row.names = FALSE, right = FALSE)
  write.table(tier_df, file.path(work_dir, "extreme_by_tier.tsv"), sep = "\t", row.names = FALSE, quote = FALSE)
}

