use twain::chemistry::ChemistryMode;
use twain::primers::PrimerErrors;
use twain::{annotate, call, contam, db, demux, pass2, provenance};

use anyhow::Result;
use clap::{Parser, Subcommand};
use std::path::PathBuf;

#[derive(Parser)]
#[command(name = "twain", version, about = "Two-read Amplicon Inference: paired-end amplicon haplotype calling")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

// Parsed once per process; boxing the large `Call` variant would buy nothing.
#[allow(clippy::large_enum_variant)]
#[derive(Subcommand)]
enum Command {
    /// Build an allele-database snapshot (prior odds per haplotype) from level-1 evidence.
    DbBuild {
        /// Level-1 directory (the one given to `call --level1-dir`).
        #[arg(long)]
        level1_dir: PathBuf,
        /// Runs to include, comma-separated.
        #[arg(long, value_delimiter = ',')]
        runs: Vec<String>,
        /// Keep only samples whose names start with one of these, comma-separated (e.g. field
        /// samples, leaving controls out). Default: all.
        #[arg(long, value_delimiter = ',')]
        include: Vec<String>,
        /// Leave out samples whose names contain one of these, case-insensitive, comma-separated
        /// (e.g. neg,negative,pos,water,blank).
        #[arg(long, value_delimiter = ',')]
        exclude: Vec<String>,
        /// Manifest file(s) of exact samples to exclude (`sample` or `run\tsample[\treason...]`,
        /// with `*` or empty `run` matching every run; repeatable).
        #[arg(long)]
        exclude_samples: Vec<PathBuf>,
        #[arg(short = 'o', long)]
        out: PathBuf,
        #[arg(long, default_value_t = 0.2)]
        major_share: f64,
        #[arg(long, default_value_t = 50)]
        major_pairs: u64,
        #[arg(long, default_value_t = 0.001)]
        low_share: f64,
        /// Minimum major-allele sample sightings required for positive odds.
        #[arg(long, default_value_t = 1)]
        min_major_samples: u64,
        /// Minimum distinct runs with a major sighting required for positive odds.
        #[arg(long, default_value_t = 1)]
        min_major_runs: u32,
        /// A haplotype below the major gate seen at low share in this many samples is an artifact.
        #[arg(long, default_value_t = 3)]
        min_artifact_samples: u64,
        /// ... and in at least this many distinct runs.
        #[arg(long, default_value_t = 1)]
        min_artifact_runs: u32,
        /// ... and in at least this fraction of the samples covering its locus.
        #[arg(long, default_value_t = 0.0)]
        min_artifact_fraction: f64,
        /// Cap on |log10 prior odds|.
        #[arg(long, default_value_t = 2.0)]
        max_log10: f64,
        /// Cap on the artifact penalty (negative log10 odds).
        #[arg(long, default_value_t = 2.0)]
        max_neg_log10: f64,
        /// Read pairs a low-share sighting needs to count as artifact evidence.
        #[arg(long, default_value_t = 2)]
        low_min_pairs: u64,
        /// Loci count toward a sample's coverage with at least this many pairs.
        #[arg(long, default_value_t = 100)]
        min_locus_pairs: u64,
    },
    /// Extract a write-once, sample-ID-free allele evidence bundle from one or more Level-1 runs.
    ///
    /// Retains exact per-locus coverage and per-haplotype major/low summary statistics so disjoint
    /// bundles can be merged cleanly with `twain db-merge` (for LORO, regional weighting, or
    /// cross-lab sharing) without re-reading Level-1 Parquet.
    DbBundle {
        /// Level-1 directory (the one given to `call --level1-dir`).
        #[arg(long)]
        level1_dir: PathBuf,
        /// Run(s) to include, comma-separated (`--run` or `--runs`).
        #[arg(long, alias = "run", value_delimiter = ',')]
        runs: Vec<String>,
        /// Keep only samples whose names start with one of these, comma-separated. Default: all.
        #[arg(long, value_delimiter = ',')]
        include: Vec<String>,
        /// Leave out samples whose names contain one of these, case-insensitive, comma-separated.
        #[arg(long, value_delimiter = ',')]
        exclude: Vec<String>,
        /// Manifest file(s) of exact samples to exclude (`sample` or `run\tsample[\treason...]`,
        /// with `*` or empty `run` matching every run; repeatable).
        #[arg(long)]
        exclude_samples: Vec<PathBuf>,
        /// Optional geographic region tag stored in the bundle header.
        #[arg(long)]
        region: Option<String>,
        /// Optional lab tag stored in the bundle header.
        #[arg(long)]
        lab: Option<String>,
        /// Optional panel tag stored in the bundle header.
        #[arg(long)]
        panel: Option<String>,
        #[arg(short = 'o', long)]
        out: PathBuf,
        #[arg(long, default_value_t = 0.2)]
        major_share: f64,
        #[arg(long, default_value_t = 50)]
        major_pairs: u64,
        #[arg(long, default_value_t = 0.001)]
        low_share: f64,
        /// Read pairs a low-share sighting needs to count toward artifact evidence.
        #[arg(long, default_value_t = 2)]
        low_min_pairs: u64,
        /// Loci count toward a sample's coverage with at least this many pairs.
        #[arg(long, default_value_t = 100)]
        min_locus_pairs: u64,
    },
    /// Merge run-disjoint evidence bundles into a pinned prior snapshot (or a combined bundle).
    ///
    /// Pass one or more `--group <path>[,<path>...][:weight=<f>,cap=<f>,name=<s>]` specs (each path
    /// may be a bundle `.tsv` or a directory of `.tsv` bundles). Positive major-allele counts are
    /// weighted and capped per group, while artifact evidence pools unweighted across all groups.
    DbMerge {
        /// Bundle group spec: `<path>[,<path>...][:weight=<f>,cap=<f>,name=<s>]` (repeatable).
        #[arg(long = "group", required = true)]
        groups: Vec<String>,
        /// Exclude bundles for these run(s) (comma-separated, repeatable; for LORO snapshots).
        #[arg(long, value_delimiter = ',')]
        exclude_runs: Vec<String>,
        /// Emit a merged unweighted evidence bundle instead of a compiled prior snapshot.
        #[arg(long)]
        emit_bundle: bool,
        /// Optional region tag for `--emit-bundle`.
        #[arg(long)]
        region: Option<String>,
        /// Optional lab tag for `--emit-bundle`.
        #[arg(long)]
        lab: Option<String>,
        /// Optional panel tag for `--emit-bundle`.
        #[arg(long)]
        panel: Option<String>,
        #[arg(short = 'o', long)]
        out: PathBuf,
        /// Minimum unweighted major-allele sample sightings required for positive odds.
        #[arg(long, default_value_t = 1)]
        min_major_samples: u64,
        /// Minimum distinct runs with a major sighting required for positive odds.
        #[arg(long, default_value_t = 1)]
        min_major_runs: u32,
        /// Minimum low-share sample sightings (when below the major gate) for negative artifact odds.
        #[arg(long, default_value_t = 3)]
        min_artifact_samples: u64,
        /// Minimum distinct runs with a low-share sighting for negative artifact odds.
        #[arg(long, default_value_t = 1)]
        min_artifact_runs: u32,
        /// Minimum fraction of covering samples with a low-share sighting for negative artifact odds.
        #[arg(long, default_value_t = 0.0)]
        min_artifact_fraction: f64,
        /// Cap on positive log10 prior odds.
        #[arg(long, default_value_t = 2.0)]
        max_log10: f64,
        /// Cap on negative artifact penalty (|negative log10 odds|).
        #[arg(long, default_value_t = 2.0)]
        max_neg_log10: f64,
    },
    /// Demultiplex paired FASTQs by joint primer-pair matching, trim read-through and low-quality
    /// 3' ends, screen phiX, dereplicate, and (with --level1-dir) run Pass 1 straight to Level-1
    /// Parquet. Accepts one pair (-1/-2) or a TSV manifest (r1, r2[, sample]) processed in parallel.
    Demux {
        #[arg(short = '1', long, required_unless_present = "manifest", requires = "r2", conflicts_with = "manifest")]
        r1: Option<PathBuf>,
        #[arg(short = '2', long, requires = "r1", conflicts_with = "manifest")]
        r2: Option<PathBuf>,
        /// Tab-separated manifest (`r1_path\tr2_path[\tsample_id]`) for multi-sample parallel
        /// execution with a shared panel and bounded memory.
        #[arg(long, conflicts_with_all = ["r1", "r2"])]
        manifest: Option<PathBuf>,
        /// Amplicon table: target_name, fwd_primer, rev_primer (+ optional chrom, insert_start,
        /// insert_end, 0-based half-open primer-exclusive insert coordinates).
        #[arg(short = 'a', long)]
        amplicon_info: PathBuf,
        /// Panel reference FASTA; sets the expected insert length when amplicon_info lacks insert_*.
        #[arg(long)]
        reference: Option<PathBuf>,
        /// Write Level-1 Parquet (fused Pass 1) under this directory.
        #[arg(long)]
        level1_dir: Option<PathBuf>,
        /// Run name for --level1-dir (required with -1/-2; default: the manifest's parent directory).
        #[arg(long)]
        run_name: Option<String>,
        /// Also write <sample>.derep.{bin,tsv} stores here (for `twain call --derep-dir` or DADA2).
        #[arg(long)]
        derep_dir: Option<PathBuf>,
        /// Per-file chemistry: auto (detect from header / Q-bins / poly-G), 2colour, or 4colour.
        #[arg(long, default_value = "auto", value_name = "MODE")]
        chemistry: String,
        /// Primer mismatches allowed per primer: 0 = exact, an integer ≥ 1 = count, 0 < x < 1 = rate.
        #[arg(short = 'e', long, default_value_t = 1.0)]
        primer_errors: f64,
        /// Quality cutoff for the single 3' trim.
        #[arg(short = 'q', long, default_value_t = demux::DEFAULT_QUALITY)]
        quality: i32,
        /// Drop pairs where either read is shorter than this after trimming.
        #[arg(short = 'm', long, default_value_t = demux::DEFAULT_MIN_LEN)]
        min_len: usize,
        /// Pass-1 expected-error cap per merged pair (overlap-aware). Used with --level1-dir.
        #[arg(long, default_value_t = call::DEFAULT_MAX_EE)]
        max_ee: f64,
        /// Keep reads that match the phiX genome.
        #[arg(long)]
        keep_phix: bool,
        /// Worker threads for `--manifest` mode.
        #[arg(short = 't', long, default_value_t = 1)]
        threads: usize,
        /// Soft cap (MiB) on concurrent compressed R1+R2 FASTQ bytes in flight across `--manifest`
        /// workers (0 = unlimited).
        #[arg(long, default_value_t = demux::DEFAULT_MAX_INFLIGHT_MB)]
        max_inflight_mb: u64,
    },
    /// Align denoised ASVs to their references, mask low-complexity regions, build
    /// pseudo-CIGARs and write the allele tables.
    ///
    /// Replaces mad4hatter v1.0's postprocessing chain (collapse concatenated reads, align,
    /// filter, homopolymer + tandem-repeat masking, pseudo-CIGARs, allele table). Writes
    /// allele_data.txt, allele_data_collapsed.txt and the aligned table the resistance marker
    /// module reads (masked.alignments.txt, or filtered.alignments.txt without masking).
    Annotate {
        /// DADA2 clusters (dada2.clusters.txt).
        #[arg(long)]
        clusters: PathBuf,
        /// Targeted reference FASTA (one record per target_name).
        #[arg(long)]
        reference: PathBuf,
        /// Amplicon table with target_name and pool columns.
        #[arg(long)]
        amplicon_info: PathBuf,
        /// Tandem-repeat mask from `trf ... -m` (a FASTA with repeats as N).
        #[arg(long)]
        trf_mask: Option<PathBuf>,
        /// Mask homopolymers longer than this many bases.
        #[arg(long, default_value_t = 5)]
        homopolymer_threshold: i64,
        #[arg(long)]
        no_homopolymer_mask: bool,
        /// Skip masking entirely (v1.0: --masked_fasta set, or both mask types disabled).
        #[arg(long)]
        no_masking: bool,
        /// Keep ASVs whose alignment score is strictly above this.
        #[arg(long, default_value_t = 60.0)]
        alignment_threshold: f64,
        /// Don't collapse concatenated (unmerged, 10 N) reads first (v1.0 --just_concatenate false).
        #[arg(long)]
        no_collapse: bool,
        #[arg(short = 'o', long, default_value = ".")]
        out_dir: PathBuf,
        /// Also write v1.0's intermediate files here (for comparison).
        #[arg(long)]
        intermediates: Option<PathBuf>,
    },
    /// Rich lossless annotation from `calls.tsv` (writes `haplotypes.tsv`, `alleles.tsv`, and
    /// optionally `tracts.tsv` with native exact-period HP/STR variant typing and `core_asv`).
    AnnotateRich {
        /// Called alleles table from Pass 2 / contam (`calls.tsv`).
        #[arg(long)]
        calls: PathBuf,
        /// Targeted reference FASTA (one record per target_name).
        #[arg(long)]
        reference: PathBuf,
        /// Amplicon table with target_name (and optional pool / insert_start / insert_end columns).
        #[arg(long)]
        amplicon_info: PathBuf,
        /// Minimum alignment score for `aln_status = ok` (lower-scoring rows are kept as `low_score`).
        #[arg(long, default_value_t = 60.0)]
        alignment_threshold: f64,
        /// Minimum homopolymer run length (p = 1) in reference to define an HP tract.
        #[arg(long, default_value_t = 5)]
        hp_min_run: usize,
        /// Minimum copy count for dinucleotide (p = 2) STR tracts.
        #[arg(long, default_value_t = 4)]
        str_min_copies_p2: usize,
        /// Minimum copy count for p = 3..=str_max_period STR tracts.
        #[arg(long, default_value_t = 3)]
        str_min_copies: usize,
        /// Maximum repeat period (inclusive) classified as STR.
        #[arg(long, default_value_t = 6)]
        str_max_period: usize,
        /// Also write `tracts.tsv` listing all detected reference repeat tracts.
        #[arg(long)]
        emit_tracts: bool,
        /// Optional drug-resistance marker table (e.g. `panel/principal_resistance_marker_info_table.tsv`)
        /// to emit `aa_calls.tsv` and `aa_haplotypes.tsv`.
        #[arg(long)]
        markers: Option<PathBuf>,
        /// Optional CDS exon coordinate table (e.g. `panel/cds.tsv`) to emit `aa_variants.tsv`
        /// (novel nonsynonymous/stop/frameshift scanning) and exon-aware frameshift detection.
        #[arg(long)]
        cds: Option<PathBuf>,
        /// Output directory for `haplotypes.tsv`, `alleles.tsv`, and optional AA tables.
        #[arg(short = 'o', long)]
        out_dir: PathBuf,
    },
    /// Filter and project canonical `annotate-rich` outputs (`haplotypes.tsv`, `alleles.tsv`,
    /// `aa_calls.tsv`) into filtered allele or drug-resistance tables.
    Export {
        /// Directory containing `haplotypes.tsv`, `alleles.tsv` (and `aa_calls.tsv` for resistance).
        #[arg(long)]
        from: PathBuf,
        /// Output table: `alleles` (default) or `resistance`.
        #[arg(long, default_value = "alleles")]
        table: String,
        /// Allele repeat-handling mode: `core` (default, HP/STR-reverted), `exact` (full ASV),
        /// or `masked` (MAD4HatTeR TRF + homopolymer N-masking; requires `--reference`).
        /// For standalone legacy v1.0 annotation on DADA2 clusters, use `twain annotate`.
        #[arg(long, default_value = "core")]
        collapse: String,
        /// Filter policy preset: `default`, `strict`, or `none`.
        #[arg(long, default_value = "default")]
        policy: String,
        /// Optional comma-separated columns (`source` or `source:header`, e.g. `sample:sampleID,locus,allele_id:allele,reads`).
        #[arg(long)]
        columns: Option<String>,
        /// Disable TRF tandem-repeat masking when `--collapse masked`.
        #[arg(long)]
        no_trf_mask: bool,
        /// Homopolymer length threshold (`> N` bp masked) when `--collapse masked` (default 5; 0 disables).
        #[arg(long)]
        homopolymer_threshold: Option<i64>,
        /// Keep `aln_status = junction` rows in addition to `ok`.
        #[arg(long)]
        keep_junction: bool,
        /// Comma-separated additional flag tokens to drop (e.g. `damage,single_read_site`).
        #[arg(long)]
        drop_flags: Option<String>,
        /// Comma-separated flag tokens to keep even if dropped by the preset (e.g. `stutter`).
        #[arg(long)]
        keep_flags: Option<String>,
        /// Override post-collapse minimum reads per allele.
        #[arg(long)]
        min_reads: Option<i64>,
        /// Override post-collapse minimum share per allele (0..1).
        #[arg(long)]
        min_share: Option<f64>,
        /// Override post-collapse minimum total reads per `(sample, locus)`.
        #[arg(long)]
        min_locus_reads: Option<i64>,
        /// Optional JSON filter policy (inline JSON string or path to a `.json` file).
        #[arg(long)]
        policy_json: Option<String>,
        /// Resistance overlap strategy across covering targets: `sum_reads`, `equal_target_weight`, or `max_depth_target`.
        #[arg(long)]
        overlap_strategy: Option<String>,
        /// Resistance upstream-frameshift handling: `artefact`, `no_call`, or `flag`.
        #[arg(long)]
        upstream_fs: Option<String>,
        /// Resistance structural-variant handling: `artefact_status` or `no_call`.
        #[arg(long)]
        structural_variants: Option<String>,
        /// Resistance discordant overlapping-target action: `flag` or `no_call`.
        #[arg(long)]
        discordance_action: Option<String>,
        /// Max pairwise `|Δwsaf|` warning threshold (`0..1` or `none` to disable).
        #[arg(long)]
        wsaf_divergence_warn: Option<String>,
        /// Minimum Fréchet/pigeonhole cis frequency for multi-locus confirmation (`0..1` or `none`).
        #[arg(long)]
        pigeonhole_min_cis: Option<String>,
        /// Multi-locus profile denominator rule: `complete_only` or `all_resolved`.
        #[arg(long)]
        profile_denominator: Option<String>,
        /// Comma-separated resistance marker categories to include (e.g. `drug_resistance`,
        /// `vaccine_antigen`, `background`). Default: all categories.
        #[arg(long)]
        categories: Option<String>,
        /// Resistance export format: `summary` (default), `allele_prev`, `haplotype_prev`,
        /// `sample_profiles`, `matrix`, `wsaf_matrix`, `novel`, `resmarker`, `resmarker_mhap`,
        /// `mad4hatter`, or `all`.
        #[arg(long, default_value = "summary")]
        format: String,
        /// Optional metadata stratification `<metadata.tsv>:<column>` for resistance prevalence tables.
        #[arg(long)]
        stratify: Option<String>,
        /// Optional TRF mask FASTA (used with `--collapse masked`; missing loci are auto-computed).
        #[arg(long)]
        trf_mask: Option<PathBuf>,
        /// Reference FASTA (required with `--collapse masked`).
        #[arg(long)]
        reference: Option<PathBuf>,
        /// Output directory for projected tables and `export.json`.
        #[arg(short = 'o', long)]
        out_dir: PathBuf,
    },
    /// Call alleles from the demultiplexed store or archived Level-1 Parquet (replaces DADA2).
    ///
    /// Pass 1 merges each read pair into one haplotype (with overlap spans and resolved
    /// disagreements) and optionally writes immutable Level-1 Parquet (`--level1-dir`). Pass 2
    /// (`--model`) tests candidates against a physical error model of PCR jackpots, DNA damage,
    /// empirical-Bayes site rates, and optional cross-run allele priors (`--db`) and pinned run
    /// calibration (`--calibration`). Writes `dada2.clusters.txt` in the v1.0 layout plus
    /// `calls.tsv` and `samples.tsv`.
    Call {
        /// Directory with <sample>.derep.{tsv,bin} from `twain demux --derep-dir`.
        #[arg(long, required_unless_present = "from_level1")]
        derep_dir: Option<PathBuf>,
        /// Skip pass 1: read this level-1 directory (the run named by --run-name) instead.
        #[arg(long, conflicts_with = "derep_dir")]
        from_level1: Option<PathBuf>,
        /// Amplicon table: target_name, fwd_primer, rev_primer (+ optional insert_start, insert_end,
        /// which set each locus's expected merged length).
        #[arg(long)]
        amplicon_info: PathBuf,
        /// Panel reference FASTA (annotate's reference.fasta). Sets a locus's expected merged
        /// length when amplicon_info has no insert_* columns; without either, the read overlap
        /// comes from the sample's most common read pair.
        #[arg(long)]
        reference: Option<PathBuf>,
        #[arg(short = 'o', long, default_value = "dada2.clusters.txt")]
        out: PathBuf,
        /// Also write each sample's evidence table (<sample>.evidence.tsv) here.
        #[arg(long)]
        evidence_dir: Option<PathBuf>,
        /// Write the run's level-1 evidence as Parquet under this directory
        /// (<dir>/pass1=<version>/run=<run>/). Write-once: an existing partition is an error.
        #[arg(long)]
        level1_dir: Option<PathBuf>,
        /// Run name for the level-1 partition (default: the parent of --derep-dir).
        #[arg(long)]
        run_name: Option<String>,
        /// Pass-1 expected-error cap per merged read pair (overlap-aware). Default 3.0.
        /// Only meaningful with --derep-dir; an error with --from-level1.
        #[arg(long)]
        max_ee: Option<f64>,
        /// Pass 2 with the error model (docs/design/caller.md) instead of the placeholder read and
        /// share thresholds. Defaults are the settings chosen on the training runs and checked on
        /// the NICD and AAD1017ZANZ hold-outs (RESEARCH.md §7): PCR jackpots and two-error
        /// lineages, per-sample N from discrete NB read sampling around the qPCR prior, threshold
        /// 10^-5.
        #[arg(long)]
        model: bool,
        /// Model: a haplotype is called when its read pairs are this improbable as errors
        /// (log10 of the tail probability, negated), shifted by its database prior odds.
        #[arg(long, default_value_t = 5.0)]
        log10p: f64,
        /// Model: minimum read pairs for an allele to serve as a parent in the rate fit.
        #[arg(long, default_value_t = 50)]
        min_parent: u64,
        /// Model: pseudo read pairs at the class rate in each per-edit rate.
        #[arg(long, default_value_t = 2000.0)]
        pseudo: f64,
        /// Model: negative-binomial overdispersion of error counts.
        #[arg(long, default_value_t = 0.25)]
        phi: f64,
        /// Model: leave out PCR jackpots (stage 2) and everything built on them (N, damage).
        #[arg(long)]
        no_jackpot: bool,
        /// Jackpots: TSV with columns sample, density (qPCR parasites/µL). Samples not listed get
        /// their input genomes from their own reads.
        #[arg(long)]
        densities: Option<PathBuf>,
        /// Jackpots: input genomes per locus per parasite/µL (the qPCR prior's centre; per lab
        /// protocol: ~0.03 for ENV DBS, ~0.15 for ISGlobal culture DNA).
        #[arg(long, default_value_t = 0.03)]
        kappa: f64,
        /// Jackpots: PCR efficiency per cycle.
        #[arg(long, default_value_t = 0.9)]
        eta: f64,
        /// Jackpots: PCR cycles in total.
        #[arg(long, default_value_t = 30.0)]
        cycles: f64,
        /// Jackpots: amplification noise shape (a lineage's share varies as Gamma(alpha, 1/alpha)).
        #[arg(long, default_value_t = 8.0)]
        alpha: f64,
        /// Jackpots: a locus's templates scale with its depth over the sample median, clamped to
        /// [--min-depth-ratio, --max-depth-ratio]. The default 1 and 1 gives every locus the
        /// sample's N: deep loci amplify faster but don't hold more genomes (RESEARCH.md §7).
        #[arg(long, default_value_t = 1.0)]
        max_depth_ratio: f64,
        #[arg(long, default_value_t = 1.0)]
        min_depth_ratio: f64,
        /// Jackpots: refine N from the sample's own errors, with the qPCR density as a log-normal
        /// prior of this SD (natural log). 0 = N is kappa x density.
        #[arg(long, default_value_t = 0.7)]
        sigma_n: f64,
        /// Jackpots: estimate N with class rates only, leaving recurring hotspot sites out.
        #[arg(long)]
        no_site_rates: bool,
        /// Contamination step after calling: flags cross-talk and plate-sample matches in
        /// flags.tsv and contamination.tsv, and populates crosstalk_p and plate_match_frac in
        /// calls.tsv (NA when disabled or not applicable; calls are never removed).
        #[arg(long)]
        contamination: bool,
        /// Contamination: case-insensitive substrings marking negative controls, comma-separated.
        #[arg(long, value_delimiter = ',', default_value = "neg,blank,water,ntc")]
        negative_patterns: Vec<String>,
        /// Contamination: cross-talk rate when the run has no negative controls.
        #[arg(long, default_value_t = 1e-5)]
        crosstalk_rate: f64,
        /// Contamination: flag a sample's calls matching another sample's majors when they cover at
        /// least this fraction of the loci where the two differ.
        #[arg(long, default_value_t = 0.5)]
        match_fraction: f64,
        /// Contamination: quantile of the negatives' read fractions taken as the cross-talk rate.
        #[arg(long, default_value_t = 0.75)]
        crosstalk_quantile: f64,
        /// Contamination: negatives holding more than this fraction of the run are contaminated
        /// wells and don't set the cross-talk rate.
        #[arg(long, default_value_t = 1e-4)]
        max_negative_fraction: f64,
        /// Contamination: also flag calls that reproduce another sample's majors (for field plates;
        /// on lab-control plates mixtures share strains and real minors get flagged).
        #[arg(long)]
        plate_match: bool,
        /// Model: allele-database snapshot (`db-build`); a haplotype's log10 prior odds move its
        /// call threshold.
        #[arg(long)]
        db: Option<PathBuf>,
        /// Model: weight of the database log odds against the null tail. Leave-one-run-out on
        /// the training runs and NICD favoured 3-4 on ENV and NICD, slightly <1 on ISGlobal.
        #[arg(long, default_value_t = 1.0)]
        db_weight: f64,
        /// Jackpots: don't model two-error lineages (two-edit children) as jackpots.
        #[arg(long)]
        no_double_jackpots: bool,
        /// Jackpots: early cycles modelled explicitly.
        #[arg(long, default_value_t = 8)]
        cmax: usize,
        /// Minimum read pairs for a call (placeholder default 10; the model uses 3 unless set).
        #[arg(long)]
        min_reads: Option<u64>,
        /// Minimum share of the locus's read pairs (placeholder default 0.01; model 0.005).
        #[arg(long)]
        min_share: Option<f64>,
        /// Pinned run calibration (`twain calibrate-run`): calls each sample independently of
        /// what else is in the batch (batch-invariant, caller.md R7).
        #[arg(long)]
        calibration: Option<PathBuf>,
        /// Call only the named sample(s); repeatable.
        #[arg(long)]
        sample: Vec<String>,
        #[arg(short = 't', long, default_value_t = 1)]
        threads: usize,
    },
    /// Fit a run-level error calibration from level 1 (or a demux store) and write a pinned file.
    /// Pass it to `call --model --calibration` so each sample is called independently (R7).
    CalibrateRun {
        /// Directory with <sample>.derep.{tsv,bin} from `twain demux --derep-dir`.
        #[arg(long, required_unless_present = "from_level1")]
        derep_dir: Option<PathBuf>,
        /// Read this level-1 directory (the run named by --run-name) instead of running pass 1.
        #[arg(long, conflicts_with = "derep_dir")]
        from_level1: Option<PathBuf>,
        /// Amplicon table with a target_name column (needed with --derep-dir).
        #[arg(long)]
        amplicon_info: Option<PathBuf>,
        /// Panel reference FASTA; sets the expected insert length when amplicon_info lacks insert_*.
        #[arg(long)]
        reference: Option<PathBuf>,
        /// Run name (required with --from-level1; defaults to parent of --derep-dir).
        #[arg(long)]
        run_name: Option<String>,
        /// Pass-1 expected-error cap per merged read pair (overlap-aware). Default 3.0.
        /// Only meaningful with --derep-dir; an error with --from-level1.
        #[arg(long)]
        max_ee: Option<f64>,
        /// Output calibration TSV file.
        #[arg(short = 'o', long, default_value = "calibration.tsv")]
        out: PathBuf,
        /// Minimum read pairs for an allele to serve as a parent in the rate fit.
        #[arg(long, default_value_t = 50)]
        min_parent: u64,
        #[arg(short = 't', long, default_value_t = 1)]
        threads: usize,
    },
}

/// `--max-ee` on `call`/`calibrate-run`: Pass-1 only, so an error with `--from-level1`.
fn resolve_max_ee(from_level1: bool, max_ee: Option<f64>) -> Result<f64> {
    if from_level1 && max_ee.is_some() {
        anyhow::bail!("--max-ee applies to Pass 1; --from-level1 reuses stored Pass-1 evidence");
    }
    call::validate_max_ee(max_ee.unwrap_or(call::DEFAULT_MAX_EE))
}

/// Parses `--stratify <metadata.tsv>:<column>` TSV content into a `CohortConfig`,
/// populating `entry.plate` / `entry.project` alongside `entry.attributes` so
/// `resolve_strata` matches the browser identically for all stratifiable fields.
fn parse_stratify_cohort(
    meta_text: &str,
    col_name: &str,
    meta_path: &str,
) -> Result<annotate::resistance::CohortConfig> {
    use annotate::resistance::{CohortConfig, SampleContextEntry};
    let mut mlines = meta_text.lines();
    let mh: Vec<&str> = mlines
        .next()
        .unwrap_or("")
        .trim_end_matches('\r')
        .split('\t')
        .collect();
    let c_samp = mh
        .iter()
        .position(|&x| matches!(x, "sample" | "sample_name" | "specimen_name"))
        .ok_or_else(|| anyhow::anyhow!("metadata file '{meta_path}' missing sample column"))?;
    let c_val = mh
        .iter()
        .position(|&x| x == col_name)
        .ok_or_else(|| anyhow::anyhow!("metadata file '{meta_path}' missing column '{col_name}'"))?;
    let mut cfg = CohortConfig {
        stratify_by: Some(col_name.to_string()),
        ..Default::default()
    };
    for line in mlines {
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        let r: Vec<&str> = line.split('\t').collect();
        let s = r.get(c_samp).copied().unwrap_or("").trim();
        if s.is_empty() {
            continue;
        }
        let v = r.get(c_val).copied().unwrap_or("").trim();
        let entry = cfg.samples.entry(s.to_string()).or_insert_with(SampleContextEntry::default);
        if !v.is_empty() {
            match col_name {
                "plate" => entry.plate = Some(v.to_string()),
                "project" => entry.project = Some(v.to_string()),
                _ => {}
            }
            entry.attributes.insert(col_name.to_string(), v.to_string());
        }
    }
    Ok(cfg)
}

fn main() -> Result<()> {
    match Cli::parse().command {
        Command::DbBuild {
            level1_dir,
            runs,
            include,
            exclude,
            exclude_samples,
            out,
            major_share,
            major_pairs,
            low_share,
            min_major_samples,
            min_major_runs,
            min_artifact_samples,
            min_artifact_runs,
            min_artifact_fraction,
            max_log10,
            max_neg_log10,
            low_min_pairs,
            min_locus_pairs,
        } => db::build(&db::BuildOptions {
            level1_dir,
            runs,
            include_prefixes: include,
            exclude_substrings: exclude,
            exclude_samples,
            out,
            major_share,
            major_pairs,
            low_share,
            min_major_samples,
            min_major_runs,
            min_artifact_samples,
            min_artifact_runs,
            min_artifact_fraction,
            max_log10,
            max_neg_log10,
            low_min_pairs,
            min_locus_pairs,
        }),
        Command::DbBundle {
            level1_dir,
            runs,
            include,
            exclude,
            exclude_samples,
            region,
            lab,
            panel,
            out,
            major_share,
            major_pairs,
            low_share,
            low_min_pairs,
            min_locus_pairs,
        } => db::bundle(&db::BundleOptions {
            level1_dir,
            runs,
            include_prefixes: include,
            exclude_substrings: exclude,
            exclude_samples,
            thresholds: db::BundleThresholds {
                major_share,
                major_pairs,
                low_share,
                low_min_pairs,
                min_locus_pairs,
            },
            metadata: db::BundleMetadata { region, lab, panel },
            out,
        }),
        Command::DbMerge {
            groups,
            exclude_runs,
            emit_bundle,
            region,
            lab,
            panel,
            out,
            min_major_samples,
            min_major_runs,
            min_artifact_samples,
            min_artifact_runs,
            min_artifact_fraction,
            max_log10,
            max_neg_log10,
        } => {
            let parsed_groups = groups
                .iter()
                .map(|s| db::GroupSpec::parse(s))
                .collect::<Result<Vec<_>>>()?;
            db::merge(&db::MergeOptions {
                groups: parsed_groups,
                exclude_runs,
                compile: db::CompileOptions {
                    min_major_samples,
                    min_major_runs,
                    min_artifact_samples,
                    min_artifact_runs,
                    min_artifact_fraction,
                    max_log10,
                    max_neg_log10,
                },
                emit_bundle,
                metadata: db::BundleMetadata { region, lab, panel },
                out,
            })
        }
        Command::Call {
            derep_dir,
            from_level1,
            amplicon_info,
            reference,
            out,
            evidence_dir,
            level1_dir,
            run_name,
            max_ee,
            model,
            log10p,
            min_parent,
            pseudo,
            phi,
            no_jackpot,
            densities,
            kappa,
            eta,
            cycles,
            alpha,
            cmax,
            max_depth_ratio,
            min_depth_ratio,
            sigma_n,
            no_site_rates,
            no_double_jackpots,
            db,
            db_weight,
            contamination,
            negative_patterns,
            crosstalk_rate,
            match_fraction,
            crosstalk_quantile,
            max_negative_fraction,
            plate_match,
            min_reads,
            min_share,
            calibration,
            sample,
            threads,
        } => {
            let max_ee = resolve_max_ee(from_level1.is_some(), max_ee)?;
            let min_reads = min_reads.unwrap_or(if model { 3 } else { 10 });
            let jackpot = if !no_jackpot {
                let mut dens = std::collections::HashMap::new();
                if let Some(path) = &densities {
                    for (i, line) in std::fs::read_to_string(path)?.lines().enumerate() {
                        let f: Vec<&str> = line.split('\t').collect();
                        if i == 0 && f.first() == Some(&"sample") {
                            continue;
                        }
                        if let [name, d, ..] = f.as_slice() {
                            dens.insert(name.to_string(), d.parse::<f64>()?);
                        }
                    }
                }
                Some(pass2::Jackpot {
                    kappa,
                    eta,
                    cycles,
                    alpha,
                    cmax,
                    max_depth_ratio,
                    min_depth_ratio,
                    sigma_n: (sigma_n > 0.0).then_some(sigma_n),
                    site_rates: !no_site_rates,
                    densities: dens,
                })
            } else {
                None
            };
            let min_share = min_share.unwrap_or(if model { 0.005 } else { 0.01 });
            let (db_map, db_ref) = if model {
                match &db {
                    Some(p) => {
                        let loaded = db::load_with_meta(p)?;
                        let name = p
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_else(|| p.display().to_string());
                        (
                            loaded.odds,
                            Some(provenance::DbRef { name, content_hash: loaded.content_hash }),
                        )
                    }
                    None => (Default::default(), None),
                }
            } else {
                (Default::default(), None)
            };
            call::run(&call::Options {
                derep_dir,
                from_level1,
                amplicon_info,
                reference,
                out,
                evidence_dir,
                level1_dir,
                run_name,
                min_reads,
                min_share,
                threads,
                calibration,
                samples: sample,
                contamination: contamination.then(|| contam::Params {
                    negative_patterns: negative_patterns.iter().map(|x| x.to_ascii_lowercase()).collect(),
                    default_rate: crosstalk_rate,
                    match_fraction,
                    rate_quantile: crosstalk_quantile,
                    max_negative_fraction,
                    plate_match,
                }),
                densities_path: if model && !no_jackpot { densities } else { None },
                db_ref,
                max_ee,
                model: model.then_some(pass2::Params {
                    log10p,
                    min_share,
                    min_reads,
                    min_parent,
                    pseudo,
                    phi,
                    jackpot,
                    double_jackpots: !no_double_jackpots,
                    db_weight,
                    db: db_map,
                }),
            })
        }
        Command::CalibrateRun {
            derep_dir,
            from_level1,
            amplicon_info,
            reference,
            run_name,
            max_ee,
            out,
            min_parent,
            threads,
        } => {
            let max_ee = resolve_max_ee(from_level1.is_some(), max_ee)?;
            call::calibrate_run(&call::CalibrateOptions {
                derep_dir,
                from_level1,
                amplicon_info,
                reference,
                run_name,
                out,
                min_parent,
                threads,
                max_ee,
            })
        }
        Command::Demux {
            r1,
            r2,
            manifest,
            amplicon_info,
            reference,
            level1_dir,
            run_name,
            derep_dir,
            chemistry,
            primer_errors,
            quality,
            min_len,
            max_ee,
            keep_phix,
            threads,
            max_inflight_mb,
        } => {
            let params = demux::PreprocessParams {
                chemistry: ChemistryMode::parse_str(&chemistry)?,
                primer_errors: PrimerErrors::from_f64(primer_errors)?,
                quality,
                min_len,
                rm_phix: !keep_phix,
                max_ee: call::validate_max_ee(max_ee)?,
            };
            params.validate()?;
            if let Some(manifest) = manifest {
                demux::run_batch(&demux::BatchOptions {
                    manifest,
                    amplicon_info,
                    reference,
                    derep_dir,
                    level1_dir,
                    run_name,
                    params,
                    threads,
                    max_inflight_bytes: max_inflight_mb.saturating_mul(1024 * 1024),
                })
            } else {
                demux::run(&demux::Options {
                    r1: r1.expect("clap requires -1 unless --manifest is set"),
                    r2: r2.expect("clap requires -2 with -1"),
                    amplicon_info,
                    reference,
                    derep_dir,
                    level1_dir,
                    run_name,
                    params,
                })
            }
        }
        Command::Annotate {
            clusters,
            reference,
            amplicon_info,
            trf_mask,
            homopolymer_threshold,
            no_homopolymer_mask,
            no_masking,
            alignment_threshold,
            no_collapse,
            out_dir,
            intermediates,
        } => {
            let homopolymer_threshold = (!no_homopolymer_mask).then_some(homopolymer_threshold);
            annotate::run(&annotate::Options {
                masking: !no_masking && (trf_mask.is_some() || homopolymer_threshold.is_some()),
                clusters,
                reference,
                amplicon_info,
                trf_mask,
                homopolymer_threshold,
                alignment_threshold,
                collapse: !no_collapse,
                out_dir,
                intermediates,
            })
        }
        Command::AnnotateRich {
            calls,
            reference,
            amplicon_info,
            alignment_threshold,
            hp_min_run,
            str_min_copies_p2,
            str_min_copies,
            str_max_period,
            emit_tracts,
            markers,
            cds,
            out_dir,
        } => {
            let (summary, aa_summary) = annotate::rich::run(&annotate::rich::CliRichOptions {
                calls,
                reference,
                amplicon_info,
                markers,
                cds,
                out_dir,
                emit_tracts,
                rich: annotate::rich::RichOptions {
                    alignment_threshold,
                    hp_min_run,
                    str_min_copies_p2,
                    str_min_copies,
                    str_max_period,
                },
            })?;
            eprintln!(
                "annotated {} allele rows ({} unique haplotypes -> {} core haplotypes; unstable={}, repeat_complex={})",
                summary.total_allele_rows,
                summary.unique_haplotypes,
                summary.unique_core_haplotypes,
                summary.core_unstable_count,
                summary.repeat_complex_count
            );
            if let Some(aa) = aa_summary {
                eprintln!(
                    "amino acids: {} marker calls across {} covered markers, {} phased haplotypes, {} CDS variants ({} novel nonsyn/stop/indel)",
                    aa.aa_call_rows,
                    aa.covered_markers,
                    aa.aa_haplotype_rows,
                    aa.aa_variant_rows,
                    aa.novel_nonsyn_rows
                );
            }
            Ok(())
        }
        Command::Export {
            from,
            table,
            collapse,
            policy,
            columns,
            no_trf_mask,
            homopolymer_threshold,
            keep_junction,
            drop_flags,
            keep_flags,
            min_reads,
            min_share,
            min_locus_reads,
            policy_json,
            overlap_strategy,
            upstream_fs,
            structural_variants,
            discordance_action,
            wsaf_divergence_warn,
            pigeonhole_min_cis,
            profile_denominator,
            categories,
            format,
            stratify,
            trf_mask,
            reference,
            out_dir,
        } => {
            use annotate::project::{
                project_alleles_with_mask, CollapseMode, ColumnSpec, DiscordanceAction,
                FilterPolicy, OverlapStrategy, PolicyPreset, ProfileDenominator,
                StructuralVariantHandling, UpstreamFsHandling,
            };
            use annotate::resistance::{
                format_allele_prevalence_tsv, format_genotype_matrix_tsv,
                format_haplotype_prevalence_tsv, format_mad4hatter_mhap_tsv,
                format_mad4hatter_resmarker_tsv, format_novel_variants_tsv,
                format_resistance_summary_tsv, format_sample_profiles_tsv,
                project_resistance_bundle, CohortConfig, ResistanceProjectInput,
            };
            let table_lc = table.to_ascii_lowercase();
            if table_lc != "alleles" && table_lc != "resistance" {
                anyhow::bail!("unknown --table '{table}' (expected alleles or resistance)");
            }

            let preset = match policy.to_ascii_lowercase().as_str() {
                "default" => PolicyPreset::Default,
                "strict" => PolicyPreset::Strict,
                "none" => PolicyPreset::None,
                other => anyhow::bail!("unknown --policy '{other}' (expected default, strict, or none)"),
            };
            let collapse_mode = match collapse.to_ascii_lowercase().as_str() {
                "core" => CollapseMode::Core,
                "exact" => CollapseMode::Exact,
                "masked" => CollapseMode::Masked,
                "compat" => anyhow::bail!(
                    "`--collapse compat` has been removed from `twain export`; use `--collapse masked` for composable MAD4HatTeR N-masking or `twain annotate` for standalone v1.0 DADA2 cluster postprocessing"
                ),
                other => anyhow::bail!("unknown --collapse '{other}' (expected core, exact, or masked)"),
            };

            let mut fp = if let Some(pj) = policy_json.as_deref() {
                let raw = if pj.trim_start().starts_with('{') {
                    pj.to_string()
                } else {
                    std::fs::read_to_string(pj)
                        .map_err(|e| anyhow::anyhow!("reading --policy-json '{pj}': {e}"))?
                };
                FilterPolicy::from_json_with_preset_defaults(&raw)?
            } else {
                FilterPolicy::from_preset(preset, collapse_mode)
            };
            if keep_junction {
                fp.set_keep_junction(true);
            }
            if no_trf_mask {
                fp.mask_tandem_repeats = false;
            }
            if let Some(hp) = homopolymer_threshold {
                fp.homopolymer_threshold = if hp <= 0 { None } else { Some(hp) };
            }
            if let Some(cols_arg) = columns {
                fp.columns = cols_arg
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|spec| match spec.split_once(':') {
                        Some((src, hdr)) if !hdr.trim().is_empty() => {
                            ColumnSpec::aliased(src.trim(), hdr.trim())
                        }
                        _ => ColumnSpec::plain(spec),
                    })
                    .collect();
            }
            if let Some(df) = drop_flags {
                for tok in df.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    fp.drop_flags.insert(tok.to_string());
                }
            }
            if let Some(kf) = keep_flags {
                for tok in kf.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                    if tok == "stutter" {
                        fp.drop_uncollapsed_stutter = false;
                    }
                    fp.keep_flags.insert(tok.to_string());
                }
            }
            if let Some(v) = min_reads {
                fp.min_reads = v;
            }
            if let Some(v) = min_share {
                fp.min_share = v;
            }
            if let Some(v) = min_locus_reads {
                fp.min_locus_reads = v;
            }
            if let Some(v) = overlap_strategy {
                fp.overlap_strategy = match v.to_ascii_lowercase().as_str() {
                    "sum_reads" => OverlapStrategy::SumReads,
                    "equal_target_weight" => OverlapStrategy::EqualTargetWeight,
                    "max_depth_target" => OverlapStrategy::MaxDepthTarget,
                    other => anyhow::bail!(
                        "unknown --overlap-strategy '{other}' (expected sum_reads, equal_target_weight, or max_depth_target)"
                    ),
                };
            }
            if let Some(v) = upstream_fs {
                fp.upstream_fs_handling = match v.to_ascii_lowercase().as_str() {
                    "artefact" => UpstreamFsHandling::Artefact,
                    "no_call" => UpstreamFsHandling::NoCall,
                    "flag" | "ignore" => UpstreamFsHandling::Flag,
                    other => anyhow::bail!(
                        "unknown --upstream-fs '{other}' (expected artefact, no_call, or flag)"
                    ),
                };
            }
            if let Some(v) = structural_variants {
                fp.structural_variant_handling = match v.to_ascii_lowercase().as_str() {
                    "artefact_status" | "separate_status" => StructuralVariantHandling::ArtefactStatus,
                    "no_call" => StructuralVariantHandling::NoCall,
                    other => anyhow::bail!(
                        "unknown --structural-variants '{other}' (expected artefact_status or no_call)"
                    ),
                };
            }
            if let Some(v) = discordance_action {
                fp.discordance_action = match v.to_ascii_lowercase().as_str() {
                    "flag" => DiscordanceAction::Flag,
                    "no_call" => DiscordanceAction::NoCall,
                    other => anyhow::bail!(
                        "unknown --discordance-action '{other}' (expected flag or no_call)"
                    ),
                };
            }
            if let Some(v) = wsaf_divergence_warn {
                if v.eq_ignore_ascii_case("none") || v.eq_ignore_ascii_case("null") {
                    fp.wsaf_divergence_warn = None;
                } else {
                    let x: f64 = v
                        .parse()
                        .map_err(|_| anyhow::anyhow!("invalid --wsaf-divergence-warn '{v}'"))?;
                    fp.wsaf_divergence_warn = Some(x);
                }
            }
            if let Some(v) = pigeonhole_min_cis {
                if v.eq_ignore_ascii_case("none") || v.eq_ignore_ascii_case("null") {
                    fp.pigeonhole_min_cis = None;
                } else {
                    let x: f64 = v
                        .parse()
                        .map_err(|_| anyhow::anyhow!("invalid --pigeonhole-min-cis '{v}'"))?;
                    fp.pigeonhole_min_cis = Some(x);
                }
            }
            if let Some(v) = profile_denominator {
                fp.profile_denominator = match v.to_ascii_lowercase().as_str() {
                    "complete_only" => ProfileDenominator::CompleteOnly,
                    "all_resolved" => ProfileDenominator::AllResolved,
                    other => anyhow::bail!(
                        "unknown --profile-denominator '{other}' (expected complete_only or all_resolved)"
                    ),
                };
            }
            if let Some(cats) = categories {
                let parsed: Vec<String> = cats
                    .split(',')
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty())
                    .collect();
                if !parsed.is_empty() {
                    fp.categories = Some(parsed);
                }
            }

            std::fs::create_dir_all(&out_dir)?;
            let report = if table_lc == "resistance" {
                let aa_calls_path = from.join("aa_calls.tsv");
                let aa_calls = std::fs::read_to_string(&aa_calls_path)
                    .map_err(|e| anyhow::anyhow!("reading {}: {e}", aa_calls_path.display()))?;
                let aa_variants = std::fs::read_to_string(from.join("aa_variants.tsv")).ok();
                let aa_haps = std::fs::read_to_string(from.join("aa_haplotypes.tsv")).ok();
                // Lazy quantitative metric join: load alleles.tsv + haplotypes.tsv ONLY when metric cutoffs are active.
                let (alleles_opt, haps_opt) = if fp.has_metric_thresholds() {
                    (
                        std::fs::read_to_string(from.join("alleles.tsv")).ok(),
                        std::fs::read_to_string(from.join("haplotypes.tsv")).ok(),
                    )
                } else {
                    (None, None)
                };
                // Optional metadata stratification `<metadata.tsv>:<column>`
                let cohort: Option<CohortConfig> = if let Some(spec) = stratify.as_deref() {
                    let (meta_path, col_name) = spec.rsplit_once(':').ok_or_else(|| {
                        anyhow::anyhow!("--stratify expects <metadata.tsv>:<column>, got '{spec}'")
                    })?;
                    let meta_text = std::fs::read_to_string(meta_path)
                        .map_err(|e| anyhow::anyhow!("reading --stratify file '{meta_path}': {e}"))?;
                    Some(parse_stratify_cohort(&meta_text, col_name, meta_path)?)
                } else {
                    None
                };

                let input = ResistanceProjectInput {
                    aa_calls_tsv: &aa_calls,
                    aa_variants_tsv: aa_variants.as_deref(),
                    alleles_tsv: alleles_opt.as_deref(),
                    haplotypes_tsv: haps_opt.as_deref(),
                    catalog: None,
                    universe: None,
                    cohort: cohort.as_ref(),
                };
                let bundle = project_resistance_bundle(&input, &fp)?;
                let fmt_lc = format.to_ascii_lowercase();
                match fmt_lc.as_str() {
                    "summary" => {
                        let tsv = format_resistance_summary_tsv(&bundle, &fp.columns)?;
                        std::fs::write(out_dir.join("resistance_summary.tsv"), tsv)?;
                    }
                    "allele_prev" | "prevalence" => {
                        let tsv = format_allele_prevalence_tsv(&bundle)?;
                        std::fs::write(out_dir.join("resistance_allele_prevalence.tsv"), tsv)?;
                    }
                    "haplotype_prev" | "haplotypes" => {
                        let tsv = format_haplotype_prevalence_tsv(&bundle)?;
                        std::fs::write(out_dir.join("resistance_haplotype_prevalence.tsv"), tsv)?;
                    }
                    "sample_profiles" => {
                        let tsv = format_sample_profiles_tsv(&bundle)?;
                        std::fs::write(out_dir.join("resistance_sample_profiles.tsv"), tsv)?;
                    }
                    "matrix" => {
                        let tsv = format_genotype_matrix_tsv(&bundle, cohort.as_ref(), false)?;
                        std::fs::write(out_dir.join("resistance_genotype_matrix.tsv"), tsv)?;
                    }
                    "wsaf_matrix" => {
                        let tsv = format_genotype_matrix_tsv(&bundle, cohort.as_ref(), true)?;
                        std::fs::write(out_dir.join("resistance_wsaf_matrix.tsv"), tsv)?;
                    }
                    "novel" => {
                        let tsv = format_novel_variants_tsv(&bundle)?;
                        std::fs::write(out_dir.join("resistance_novel_variants.tsv"), tsv)?;
                    }
                    "resmarker" => {
                        let tsv = format_mad4hatter_resmarker_tsv(
                            &aa_calls,
                            alleles_opt.as_deref(),
                            haps_opt.as_deref(),
                            &fp,
                        )?;
                        std::fs::write(out_dir.join("resmarker_table.txt"), tsv)?;
                    }
                    "resmarker_mhap" => {
                        let tsv = format_mad4hatter_mhap_tsv(
                            &aa_calls,
                            aa_haps.as_deref(),
                            alleles_opt.as_deref(),
                            haps_opt.as_deref(),
                            &fp,
                        )?;
                        std::fs::write(out_dir.join("resmarker_microhaplotype_table.txt"), tsv)?;
                    }
                    "mad4hatter" => {
                        let res = format_mad4hatter_resmarker_tsv(
                            &aa_calls,
                            alleles_opt.as_deref(),
                            haps_opt.as_deref(),
                            &fp,
                        )?;
                        let mhap = format_mad4hatter_mhap_tsv(
                            &aa_calls,
                            aa_haps.as_deref(),
                            alleles_opt.as_deref(),
                            haps_opt.as_deref(),
                            &fp,
                        )?;
                        std::fs::write(out_dir.join("resmarker_table.txt"), res)?;
                        std::fs::write(out_dir.join("resmarker_microhaplotype_table.txt"), mhap)?;
                    }
                    "all" => {
                        std::fs::write(
                            out_dir.join("resistance_summary.tsv"),
                            format_resistance_summary_tsv(&bundle, &fp.columns)?,
                        )?;
                        std::fs::write(
                            out_dir.join("resistance_allele_prevalence.tsv"),
                            format_allele_prevalence_tsv(&bundle)?,
                        )?;
                        std::fs::write(
                            out_dir.join("resistance_haplotype_prevalence.tsv"),
                            format_haplotype_prevalence_tsv(&bundle)?,
                        )?;
                        std::fs::write(
                            out_dir.join("resistance_sample_profiles.tsv"),
                            format_sample_profiles_tsv(&bundle)?,
                        )?;
                        std::fs::write(
                            out_dir.join("resistance_genotype_matrix.tsv"),
                            format_genotype_matrix_tsv(&bundle, cohort.as_ref(), false)?,
                        )?;
                        std::fs::write(
                            out_dir.join("resistance_novel_variants.tsv"),
                            format_novel_variants_tsv(&bundle)?,
                        )?;
                        std::fs::write(
                            out_dir.join("resmarker_table.txt"),
                            format_mad4hatter_resmarker_tsv(
                                &aa_calls,
                                alleles_opt.as_deref(),
                                haps_opt.as_deref(),
                                &fp,
                            )?,
                        )?;
                        std::fs::write(
                            out_dir.join("resmarker_microhaplotype_table.txt"),
                            format_mad4hatter_mhap_tsv(
                                &aa_calls,
                                aa_haps.as_deref(),
                                alleles_opt.as_deref(),
                                haps_opt.as_deref(),
                                &fp,
                            )?,
                        )?;
                    }
                    other => anyhow::bail!(
                        "unknown --format '{other}' (expected summary, allele_prev, haplotype_prev, sample_profiles, matrix, wsaf_matrix, novel, resmarker, resmarker_mhap, mad4hatter, or all)"
                    ),
                }
                bundle.report
            } else {
                let alleles_path = from.join("alleles.tsv");
                let haps_path = from.join("haplotypes.tsv");
                let alleles = std::fs::read_to_string(&alleles_path)
                    .map_err(|e| anyhow::anyhow!("reading {}: {e}", alleles_path.display()))?;
                let haps = std::fs::read_to_string(&haps_path)
                    .map_err(|e| anyhow::anyhow!("reading {}: {e}", haps_path.display()))?;
                let ref_str = reference
                    .as_ref()
                    .map(|p| std::fs::read_to_string(p).map_err(|e| anyhow::anyhow!("reading {}: {e}", p.display())))
                    .transpose()?;
                let trf_str = trf_mask
                    .as_ref()
                    .map(|p| std::fs::read_to_string(p).map_err(|e| anyhow::anyhow!("reading {}: {e}", p.display())))
                    .transpose()?;
                let proj = project_alleles_with_mask(
                    &alleles,
                    &haps,
                    ref_str.as_deref(),
                    trf_str.as_deref(),
                    &fp,
                )?;
                match collapse_mode {
                    CollapseMode::Masked => {
                        std::fs::write(out_dir.join("allele_data.txt"), proj.uncollapsed_tsv)?;
                        std::fs::write(out_dir.join("allele_data_collapsed.txt"), proj.primary_tsv)?;
                    }
                    CollapseMode::Core => {
                        std::fs::write(out_dir.join("alleles_core_uncollapsed.tsv"), proj.uncollapsed_tsv)?;
                        std::fs::write(out_dir.join("alleles_core.tsv"), proj.primary_tsv)?;
                    }
                    CollapseMode::Exact => {
                        std::fs::write(out_dir.join("alleles_exact.tsv"), proj.primary_tsv)?;
                    }
                }
                proj.report
            };
            let export_meta = serde_json::json!({
                "table": table_lc,
                "policy": fp,
                "report": report,
            });
            std::fs::write(
                out_dir.join("export.json"),
                serde_json::to_string_pretty(&export_meta)? + "\n",
            )?;
            eprintln!(
                "exported {} ({:?}): {} -> {} rows (dropped: aln_status={}, flags={:?}, min_reads={}, min_share={}, min_locus_reads={})",
                table_lc,
                collapse_mode,
                report.input_rows,
                report.output_rows,
                report.dropped_aln_status,
                report.dropped_by_flag,
                report.dropped_min_reads,
                report.dropped_min_share,
                report.dropped_min_locus_reads
            );
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn max_ee_resolution() {
        assert_eq!(resolve_max_ee(false, None).unwrap(), call::DEFAULT_MAX_EE);
        assert_eq!(resolve_max_ee(false, Some(2.5)).unwrap(), 2.5);
        assert_eq!(resolve_max_ee(true, None).unwrap(), call::DEFAULT_MAX_EE);
        let e = resolve_max_ee(true, Some(3.0)).unwrap_err().to_string();
        assert_eq!(e, "--max-ee applies to Pass 1; --from-level1 reuses stored Pass-1 evidence");
        let e = resolve_max_ee(false, Some(0.0)).unwrap_err().to_string();
        assert_eq!(e, "--max-ee must be a finite number > 0");
    }

    #[test]
    fn max_ee_flag_parses_on_call_and_calibrate_run() {
        let cli = Cli::try_parse_from(["twain", "call", "--derep-dir", "d", "--amplicon-info", "a", "--max-ee", "1.5"]).unwrap();
        assert!(matches!(cli.command, Command::Call { max_ee: Some(x), .. } if x == 1.5));
        let cli = Cli::try_parse_from(["twain", "calibrate-run", "--derep-dir", "d", "--max-ee", "2"]).unwrap();
        assert!(matches!(cli.command, Command::CalibrateRun { max_ee: Some(x), .. } if x == 2.0));
    }

    fn demux_args(extra: &[&str]) -> Vec<String> {
        let mut v: Vec<String> = ["twain", "demux", "-1", "a_R1.fq", "-2", "a_R2.fq", "-a", "amp.tsv", "--derep-dir", "d"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        v.extend(extra.iter().map(|s| s.to_string()));
        v
    }

    #[test]
    fn demux_flags_and_defaults() {
        let cli = Cli::try_parse_from(demux_args(&[])).unwrap();
        let Command::Demux { chemistry, primer_errors, quality, min_len, max_ee, keep_phix, threads, .. } = cli.command
        else {
            panic!("not demux")
        };
        assert_eq!(chemistry, "auto");
        assert_eq!(primer_errors, 1.0);
        assert_eq!((quality, min_len, threads), (20, 50, 1));
        assert_eq!(max_ee, 3.0);
        assert!(!keep_phix);
        let cli = Cli::try_parse_from(demux_args(&["-e", "0", "--chemistry", "2colour", "-q", "15", "-m", "30", "--keep-phix"]))
            .unwrap();
        assert!(matches!(cli.command, Command::Demux { primer_errors, keep_phix: true, .. } if primer_errors == 0.0));
    }

    #[test]
    fn removed_demux_flags_are_rejected() {
        for flag in [
            &["--nextseq"][..],
            &["-g"],
            &["--write-fastq"],
            &["--no-fastq"],
            &["-o", "x"],
            &["--out-dir", "x"],
            &["--summary-dir", "x"],
            &["--trim-left", "1"],
            &["--trunc-q", "5"],
            &["--filter-min-len", "75"],
            &["--errors", "1"],
        ] {
            assert!(Cli::try_parse_from(demux_args(flag)).is_err(), "{flag:?} should be rejected");
        }
    }

    #[test]
    fn export_stratify_populates_plate_and_project_fields_for_resolve_strata() {
        let meta = "sample\tplate\tproject\tsite\nS1\tPlateA\tStudy1\tKisumu\nS2\tPlateB\tStudy2\tMombasa\n";
        let plate_cfg = parse_stratify_cohort(meta, "plate", "meta.tsv").unwrap();
        assert_eq!(plate_cfg.stratify_by.as_deref(), Some("plate"));
        assert_eq!(plate_cfg.samples["S1"].plate.as_deref(), Some("PlateA"));
        assert_eq!(plate_cfg.samples["S1"].attributes.get("plate").map(String::as_str), Some("PlateA"));
        assert_eq!(plate_cfg.samples["S2"].plate.as_deref(), Some("PlateB"));

        let proj_cfg = parse_stratify_cohort(meta, "project", "meta.tsv").unwrap();
        assert_eq!(proj_cfg.stratify_by.as_deref(), Some("project"));
        assert_eq!(proj_cfg.samples["S1"].project.as_deref(), Some("Study1"));
        assert_eq!(proj_cfg.samples["S1"].attributes.get("project").map(String::as_str), Some("Study1"));

        // Verify end-to-end projection produces real plate & project strata (not "Unassigned")
        let aa_calls = "\
sample\tgene\tgene_id\taa_position\ttarget\thap_id\tref_codon\tcodon\tref_aa\tsensitive_aa\taa\teffect\tupstream_fs\treads\tshare\taln_status\tflags\tsensitive_effect\n\
S1\tcrt\t0709000\t76\tT1\th1\tAAA\tACA\tK\tK\tT\tnonsyn\tfalse\t80\t1.0\tok\t\tnonsyn\n\
S2\tcrt\t0709000\t76\tT1\th1\tAAA\tAAA\tK\tK\tK\tref\tfalse\t80\t1.0\tok\t\twt\n";
        let fp = annotate::project::FilterPolicy::resistance_standard();
        let b_plate = annotate::resistance::project_resistance_bundle(
            &annotate::resistance::ResistanceProjectInput {
                cohort: Some(&plate_cfg),
                ..annotate::resistance::ResistanceProjectInput::from_aa_calls(aa_calls)
            },
            &fp,
        )
        .unwrap();
        let plate_strata: std::collections::BTreeSet<&str> =
            b_plate.allele_prevalence.iter().map(|r| r.stratum_value.as_str()).collect();
        assert!(plate_strata.contains("PlateA") && plate_strata.contains("PlateB"));
        assert!(!plate_strata.contains("Unassigned"));

        let b_proj = annotate::resistance::project_resistance_bundle(
            &annotate::resistance::ResistanceProjectInput {
                cohort: Some(&proj_cfg),
                ..annotate::resistance::ResistanceProjectInput::from_aa_calls(aa_calls)
            },
            &fp,
        )
        .unwrap();
        let proj_strata: std::collections::BTreeSet<&str> =
            b_proj.allele_prevalence.iter().map(|r| r.stratum_value.as_str()).collect();
        assert!(proj_strata.contains("Study1") && proj_strata.contains("Study2"));
        assert!(!proj_strata.contains("Unassigned"));
    }

    #[test]
    fn export_categories_flag_parses() {
        let cli = Cli::try_parse_from([
            "twain",
            "export",
            "--from",
            "d",
            "--table",
            "resistance",
            "--categories",
            "drug_resistance,vaccine_antigen",
            "-o",
            "out",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Export { categories: Some(ref c), .. } if c == "drug_resistance,vaccine_antigen"
        ));
    }
}
