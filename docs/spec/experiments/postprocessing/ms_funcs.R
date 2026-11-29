# Function to find 'N' positions
get_masked_pos <- function(sequence) {
  out <- unlist(gregexpr("N", sequence, ignore.case = TRUE))
  if (length(out) == 1 && out == -1) {
    return (NA)
  } else {
    return (out)
  }
}

# Function to get positions of 'N' from a FASTA file
get_fasta_masked_positions <- function(fasta_path) {
  fasta <- readDNAStringSet(fasta_path)
  positions_df <- data.frame(refid = names(fasta), stringsAsFactors = FALSE)
  positions_df$pos <- lapply(fasta, function(x) get_masked_pos(as.character(x)))
  names(positions_df)[2] <- fasta_path 
  return(positions_df)
}

# Function to mask aligned sequence
mask_aligned_sequence <- function(pos, refseq) {
  if (is.null(pos) || (is.list(pos) && length(pos) == 0)) {
    return (refseq)
  }
  pattern <- gregexpr("[^-]+|-+", refseq)
  split_string <- regmatches(refseq, pattern)[[1]]
  string_homo_tr_ref_seq <- str_remove_all(refseq, "-")
  string_homo_tr_ref_seq <- strsplit(as.character(string_homo_tr_ref_seq), "")[[1]]
  string_homo_tr_ref_seq[unlist(pos)] <- "N"
  string_homo_tr_ref_seq <- paste(string_homo_tr_ref_seq, collapse = "")
  newstring <- character()
  for(chunk in split_string) {
    if(grepl("-", chunk)) {
      newstring <- paste0(newstring, chunk)
    } else {
      newstring <- paste0(newstring, substr(string_homo_tr_ref_seq, 1, nchar(chunk)))
      string_homo_tr_ref_seq <- substr(string_homo_tr_ref_seq, nchar(chunk) + 1,
                                       nchar(string_homo_tr_ref_seq))
    }
  }
  return(newstring)
}

mask_aligned_hapseq <- function(masking_positions, refseq, hapseq) {

  # Early exit if nothing to mask
  if (is.null(masking_positions) || length(masking_positions) == 0) {
    return(hapseq)
  }

  # Find one-based insertion (gap) positions in refseq
  insertion_positions <- which(strsplit(refseq, "")[[1]] == "-")

  # Shift masking positions to account for insertions
  for (insertion_position in insertion_positions) {
    masking_positions <- ifelse(
      masking_positions >= insertion_position,
      masking_positions + 1,
      masking_positions
    )
  }

  # Apply mask to hapseq using updated coordinates
  hapseq_chars <- strsplit(hapseq, "")[[1]]
  hapseq_chars[masking_positions] <- "n"
  hapseq <- paste(hapseq_chars, collapse = "")

  # Remove indels inside masking regions (N[ACTG]N -> NN)
  hapseq <- gsub("n[ACTG]n", "nn", hapseq)

  return(hapseq)
}
