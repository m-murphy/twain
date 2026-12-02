//! `twain annotate` on full-insert ASVs against the bundled pre-trimmed `panel/v1` references:
//! the CLI path (`annotate::run`) and the WASM path (`annotate_in_memory`) agree byte for byte,
//! and reference-identical ASVs get pseudo-CIGAR `.`.

use std::fs;
use std::path::Path;
use twain::annotate::{self, annotate_in_memory, InMemoryOptions};

fn read_fasta(text: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for line in text.lines() {
        if let Some(name) = line.strip_prefix('>') {
            out.push((name.to_string(), String::new()));
        } else if let Some((_, seq)) = out.last_mut() {
            seq.push_str(line.trim());
        }
    }
    out
}

#[test]
fn cli_and_in_memory_agree() {
    let panel = Path::new(env!("CARGO_MANIFEST_DIR")).join("panel/v1");
    let reference_fasta = fs::read_to_string(panel.join("v1_reference.fasta")).unwrap();
    let info = fs::read_to_string(panel.join("v1_amplicon_info.tsv")).unwrap();
    // The bundled table has no pool column; annotate needs one.
    let info: String = info
        .lines()
        .enumerate()
        .map(|(i, l)| format!("{l}\t{}\n", if i == 0 { "pool" } else { "1A" }))
        .collect();

    let refs = read_fasta(&reference_fasta);
    let (l1, r1) = &refs[0];
    let (l2, r2) = &refs[1];
    // Flanks stand in for the trimmed genome bases; any base works.
    let full1 = format!("G{r1}C");
    let mut snp1 = full1.clone().into_bytes();
    snp1[60] = if snp1[60] == b'A' { b'C' } else { b'A' };
    let snp1 = String::from_utf8(snp1).unwrap();
    let full2 = format!("T{r2}A");
    let clusters = format!(
        "sampleID\tlocus\tasv\treads\tallele\n\
         s1\t{l1}\t{full1}\t100\t{l1}.1\n\
         s1\t{l1}\t{snp1}\t40\t{l1}.2\n\
         s2\t{l2}\t{full2}\t70\t{l2}.1\n"
    );

    let work = std::env::temp_dir().join(format!("twain-annotate-overhang-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(&work).unwrap();
    let (clusters_p, ref_p, info_p) = (work.join("clusters.tsv"), work.join("ref.fasta"), work.join("info.tsv"));
    fs::write(&clusters_p, &clusters).unwrap();
    fs::write(&ref_p, &reference_fasta).unwrap();
    fs::write(&info_p, &info).unwrap();

    let defaults = InMemoryOptions::default();
    let out_dir = work.join("out");
    annotate::run(&annotate::Options {
        clusters: clusters_p,
        reference: ref_p,
        amplicon_info: info_p,
        trf_mask: None,
        homopolymer_threshold: defaults.homopolymer_threshold,
        masking: defaults.masking,
        alignment_threshold: defaults.alignment_threshold,
        collapse: defaults.collapse,
        out_dir: out_dir.clone(),
        intermediates: None,
    })
    .unwrap();
    let mem = annotate_in_memory(&clusters, &reference_fasta, &info, None, &defaults).unwrap();

    let read = |name: &str| fs::read_to_string(out_dir.join(name)).unwrap();
    assert_eq!(read("allele_data.txt"), mem.allele_data);
    assert_eq!(read("allele_data_collapsed.txt"), mem.allele_data_collapsed);
    assert_eq!(read(&mem.alignments_filename), mem.alignments);

    // allele_data: sample_name target_name asv pseudocigar_unmasked asv_masked pseudocigar_masked ...
    let pc: Vec<(String, String)> = mem
        .allele_data
        .lines()
        .skip(1)
        .map(|l| {
            let f: Vec<&str> = l.split('\t').collect();
            (f[2].to_string(), f[3].to_string())
        })
        .collect();
    assert_eq!(pc.len(), 3);
    let pc_of = |asv: &str| pc.iter().find(|(a, _)| a == asv).map(|(_, p)| p.clone()).unwrap();
    // The asv column keeps the full, unclipped ASV; reference-identical ASVs show `.`.
    assert_eq!(pc_of(&full1), ".");
    assert_eq!(pc_of(&full2), ".");
    // insert[60] is reference position 60 (1-based).
    assert_eq!(pc_of(&snp1), format!("60{}", snp1.as_bytes()[60] as char));
    // Aligned table: no indels, score 2 × fasta_len.
    for l in mem.alignments.lines().skip(1) {
        let f: Vec<&str> = l.split('\t').collect();
        assert_eq!(f[7], "0", "indels in {l}");
    }
    let _ = fs::remove_dir_all(&work);
}
