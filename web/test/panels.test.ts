import { beforeAll, describe, expect, it } from "vitest";
import {
  annotate_clusters,
  annotate_rich_calls,
  build_plate_provenance_json,
  calls_header,
  clusters_header,
  compute_trf_mask_fasta,
  initSync,
  project_alleles_tsv,
  project_resistance_tsv,
} from "../../ts/wasm/twain_wasm.js";
import { buildEmbeddedPanel, normalizeCustomAmpliconInfo, resolvePresetPanel } from "../src/panels/catalog";

function parseFastaIds(fasta: string): Map<string, string> {
  const out = new Map<string, string>();
  let id = "";
  let seq: string[] = [];
  for (const raw of fasta.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith(">")) {
      if (id) out.set(id, seq.join(""));
      id = line.slice(1).split(/\s+/)[0] ?? "";
      seq = [];
    } else {
      seq.push(line);
    }
  }
  if (id) out.set(id, seq.join(""));
  return out;
}

beforeAll(async () => {
  const fs = (await import("node:fs" as string)) as { readFileSync(p: URL): Uint8Array };
  initSync({ module: fs.readFileSync(new URL("../../ts/wasm/twain_wasm_bg.wasm", import.meta.url)) });
});

describe("embedded panel catalog", () => {
  it("deduplicates the 3 shared ldh loci between D1.1 and R1.2", () => {
    const p = resolvePresetPanel("preset:d1.1+r1.2");
    expect(p.targetCount).toBe(214);
    expect(p.duplicateCount).toBe(3);
    expect(p.ampliconInfo.split("\n")[0]).toContain("\tpool");
    expect(p.referenceFasta).toContain(">");
  });

  it("merges D1.1 + R1.2 + R2.1 into 243 unique loci", () => {
    const p = resolvePresetPanel("preset:d1.1+r1.2+r2.1");
    expect(p.targetCount).toBe(243);
  });

  it("includes deduplicated pre-computed TRF masks matching reference lengths", () => {
    const d1r1 = resolvePresetPanel("preset:d1.1+r1.2");
    expect(d1r1.trfMaskFasta).toBeTruthy();
    const refs = parseFastaIds(d1r1.referenceFasta);
    const masks = parseFastaIds(d1r1.trfMaskFasta!);
    expect(masks.size).toBe(22);
    for (const [id, seq] of masks) {
      expect(refs.get(id)?.length).toBe(seq.length);
      expect(seq).toMatch(/N/);
    }

    const full = resolvePresetPanel("preset:d1.1+r1.2+r2.1");
    expect(parseFastaIds(full.trfMaskFasta!).size).toBe(28);
    // No duplicate headers in merged TRF mask FASTA.
    const headerLines = full.trfMaskFasta!.split("\n").filter((l) => l.startsWith(">"));
    expect(headerLines.length).toBe(28);
  });

  it("computes TRF masks on the fly in pure Rust matching bundled D1.1+R1.2+R2.1 TRF masks 100%", () => {
    const full = resolvePresetPanel("preset:d1.1+r1.2+r2.1");
    const computed = parseFastaIds(compute_trf_mask_fasta(full.referenceFasta));
    const bundled = parseFastaIds(full.trfMaskFasta!);
    expect(computed.size).toBe(bundled.size);
    for (const [id, seq] of bundled) {
      expect(computed.get(id)).toBe(seq);
    }
  });

  it("omits trfMaskFasta when selected pools have zero TRF tandem repeats", () => {
    const m2 = buildEmbeddedPanel(["M2.1"], "test:m2.1", "M2.1");
    expect(m2.trfMaskFasta).toBeUndefined();
    const ama1 = buildEmbeddedPanel(["ama1"], "test:ama1", "AMA1");
    expect(ama1.trfMaskFasta).toBeUndefined();
  });

  it("applies embedded TRF masking in WASM annotate_clusters and records its digest in provenance", () => {
    const d1 = resolvePresetPanel("preset:d1.1");
    const locus = "Pf3D7_01_v3-0535994-0536206";
    const refSeq = parseFastaIds(d1.referenceFasta).get(locus)!;
    // Mutate a base inside the TRF-masked 17 bp (GAT)n tandem repeat (not a homopolymer).
    const repeatIdx = refSeq.indexOf("ATGATAATGATGATGAT");
    expect(repeatIdx).toBeGreaterThan(0);
    const repeatSnpSeq = refSeq.slice(0, repeatIdx + 4) + "C" + refSeq.slice(repeatIdx + 5);

    const clustersTsv =
      clusters_header() +
      `S1\t${locus}\t${refSeq}\t100\n` +
      `S1\t${locus}\t${repeatSnpSeq}\t50\n`;

    const unmasked = annotate_clusters(clustersTsv, d1.referenceFasta, d1.ampliconInfo, null, "{}");
    const masked = annotate_clusters(
      clustersTsv,
      d1.referenceFasta,
      d1.ampliconInfo,
      d1.trfMaskFasta ?? null,
      "{}"
    );
    try {
      const unmaskedCollapsedRows = unmasked.allele_data_collapsed.trim().split("\n").slice(1);
      const maskedCollapsedRows = masked.allele_data_collapsed.trim().split("\n").slice(1);
      // Without TRF, the tandem-repeat SNP stays unmasked (2 collapsed rows); with TRF, it masks as 121+17N and collapses to 150 reads.
      expect(unmaskedCollapsedRows).toHaveLength(2);
      expect(unmasked.allele_data).toContain("125C");
      expect(unmasked.allele_data).not.toContain("121+17N");

      expect(maskedCollapsedRows).toHaveLength(1);
      expect(maskedCollapsedRows[0]).toContain("121+17N");
      expect(maskedCollapsedRows[0]).not.toContain("125C");
      expect(maskedCollapsedRows[0]).toContain("\t150\t");
    } finally {
      unmasked.free();
      masked.free();
    }

    const prov = JSON.parse(
      build_plate_provenance_json(
        "test-run",
        d1.ampliconInfo,
        d1.referenceFasta,
        d1.trfMaskFasta ?? null,
        null,
        "# run: test-run\n# samples: 1\n# min_parent: 25\n",
        false,
        null,
        "{}",
        "{}",
        false,
        null,
        true,
        "{}",
        null,
        null
      )
    ) as { inputs: { trf_mask: { name: string; fnv1a64: string } | null } };
    expect(prov.inputs.trf_mask).not.toBeNull();
    expect(prov.inputs.trf_mask?.name).toBe("trf_mask.fasta");
    expect(prov.inputs.trf_mask?.fnv1a64).toMatch(/^[0-9a-f]{16}$/);
  });

  it("runs WASM annotate_rich_calls + project_alleles_tsv + project_resistance_tsv end-to-end", () => {
    const p = resolvePresetPanel("preset:d1.1+r1.2");
    expect(p.markersTsv).toContain("dhfr");
    expect(p.cdsTsv).toContain("k13");

    const refs = parseFastaIds(p.referenceFasta);
    const crtLoc = "Pf3D7_07_v3-0403499-0403683";
    const wt = refs.get(crtLoc)!;
    // CVMNK -> CVIET (M74I + N75E + K76T)
    const cviet = wt.slice(0, 111) + "TGTGTAATTGAAACA" + wt.slice(126);
    const callsTsv =
      calls_header() +
      `S1\t${crtLoc}\t${wt}\t60\t0.6000\t0.0\t50.0\tfalse\t10.0\t0.0\t0.0\t0.0\t0.0\t1.0\t0.0\t\n` +
      `S1\t${crtLoc}\t${cviet}\t40\t0.4000\t0.0\t50.0\tfalse\t10.0\t0.0\t0.0\t0.0\t0.0\t1.0\t0.0\t\n`;

    const rich = annotate_rich_calls(
      callsTsv,
      p.referenceFasta,
      p.ampliconInfo,
      p.markersTsv ?? null,
      p.cdsTsv ?? null,
      "{}"
    );
    try {
      expect(rich.haplotypes_tsv).toContain("hap_id\tlocus\tasv");
      expect(rich.aa_calls_tsv).toContain("crt\t0709000\t76\t");
      expect(rich.aa_haplotypes_tsv).toContain("C/V/I/E/T");

      const proj = project_alleles_tsv(rich.alleles_tsv, rich.haplotypes_tsv, null);
      const res = project_resistance_tsv(rich.aa_calls_tsv, null);
      try {
        expect(proj.primary_tsv).toContain("sample\tlocus\tcore_asv\tcore_pseudocigar\treads\tpool");
        expect(res.primary_tsv).toContain("K76K/T\tMIXED\tK:60;T:40\t100\t0\t0.4000");
      } finally {
        proj.free();
        res.free();
      }
    } finally {
      rich.free();
    }
  });

  it("applies preset defaults for partial JSON policy in WASM project_alleles_tsv", () => {
    const p = resolvePresetPanel("preset:d1.1+r1.2");
    const refs = parseFastaIds(p.referenceFasta);
    const crtLoc = "Pf3D7_07_v3-0403499-0403683";
    const wt = refs.get(crtLoc)!;
    const altLowReads = wt.slice(0, 111) + "TGTGTAATTGAAACA" + wt.slice(126);
    const altStutter = wt.slice(0, 10) + (wt[10] === "A" ? "C" : "A") + wt.slice(11);
    const callsTsv =
      calls_header() +
      `S1\t${crtLoc}\t${wt}\t120\t0.8219\t0.0\t50.0\tfalse\t10.0\t0.0\t0.0\t0.0\t0.0\t1.0\t0.0\t\n` +
      `S1\t${crtLoc}\t${altLowReads}\t6\t0.0411\t0.0\t50.0\tfalse\t10.0\t0.0\t0.0\t0.0\t0.0\t1.0\t0.0\t\n` +
      `S1\t${crtLoc}\t${altStutter}\t20\t0.1370\t0.0\t50.0\tfalse\t10.0\t0.0\t0.0\t0.0\t0.0\t1.0\t0.0\tstutter\n`;

    const rich = annotate_rich_calls(callsTsv, p.referenceFasta, p.ampliconInfo, null, null, "{}");
    try {
      // Partial JSON specifies only preset + collapse: strict must inherit min_reads=10 (drops 6-read row)
      // and exact must inherit stutter drop (drops 20-read stutter row).
      const strictExact = project_alleles_tsv(
        rich.alleles_tsv,
        rich.haplotypes_tsv,
        JSON.stringify({ preset: "strict", collapse: "exact" })
      );
      try {
        const lines = strictExact.primary_tsv.trim().split("\n");
        expect(lines[0]).toBe("sample\tlocus\tasv\tpseudocigar\treads\tpool");
        expect(lines.slice(1)).toHaveLength(1);
        expect(lines[1]).toContain("\t.\t120\t");
      } finally {
        strictExact.free();
      }

      // Explicit custom overrides + custom column selection & header renaming + quantitative metric cutoff.
      const custom = project_alleles_tsv(
        rich.alleles_tsv,
        rich.haplotypes_tsv,
        JSON.stringify({
          preset: "default",
          collapse: "exact",
          keep_junction: false,
          drop_flags: [],
          min_reads: 15,
          min_share: 0.1,
          min_locus_reads: 50,
          columns: [
            { source: "sample", header: "sampleID" },
            { source: "locus" },
            { source: "allele_id", header: "allele" },
            { source: "reads" },
          ],
        })
      );
      try {
        const lines = custom.primary_tsv.trim().split("\n");
        expect(lines[0]).toBe("sampleID\tlocus\tallele\treads");
        // 120-read WT and 20-read stutter survive; 6-read allele is dropped by min_reads=15.
        expect(lines.slice(1)).toHaveLength(2);
        const rep = JSON.parse(custom.report_json) as { dropped_min_reads: number; output_rows: number };
        expect(rep.dropped_min_reads).toBe(1);
        expect(rep.output_rows).toBe(2);
      } finally {
        custom.free();
      }
      // Composable Masked mode via WASM project_alleles_tsv (TRF + homopolymer N-masking + filters).
      const maskedProj = project_alleles_tsv(
        rich.alleles_tsv,
        rich.haplotypes_tsv,
        JSON.stringify({
          preset: "default",
          collapse: "masked",
          drop_flags: ["stutter"],
          mask_tandem_repeats: true,
          homopolymer_threshold: 4, // crtLoc has 5-bp TTTTT runs (> 4 gets N-masked)
          columns: [
            { source: "sample", header: "sample_name" },
            { source: "locus", header: "target_name" },
            { source: "asv_masked" },
            { source: "pseudocigar_masked" },
            { source: "reads" },
          ],
        }),
        p.referenceFasta,
        p.trfMaskFasta ?? null
      );
      try {
        const lines = maskedProj.primary_tsv.trim().split("\n");
        expect(lines[0]).toBe("sample_name\ttarget_name\tasv_masked\tpseudocigar_masked\treads");
        expect(lines.slice(1)).toHaveLength(2); // WT + altLowReads survive; stutter dropped!
        expect(lines[1]).toContain("nnnnn");
      } finally {
        maskedProj.free();
      }

      // Explicit homopolymer_threshold: null + mask_tandem_repeats: false must disable all N-masking!
      const noMaskProj = project_alleles_tsv(
        rich.alleles_tsv,
        rich.haplotypes_tsv,
        JSON.stringify({
          collapse: "masked",
          mask_tandem_repeats: false,
          homopolymer_threshold: null,
        }),
        p.referenceFasta,
        p.trfMaskFasta ?? null
      );
      try {
        const lines = noMaskProj.primary_tsv.trim().split("\n");
        expect(lines[1]).not.toContain("n");
      } finally {
        noMaskProj.free();
      }
    } finally {
      rich.free();
    }
  });

  it("records rich_annotate provenance with markers/cds digests and omits v1 annotate/trf_mask", () => {
    const p = resolvePresetPanel("preset:d1.1+r1.2");
    const prov = JSON.parse(
      build_plate_provenance_json(
        "rich-run",
        p.ampliconInfo,
        p.referenceFasta,
        null,
        null,
        "# run: rich-run\n# samples: 1\n# min_parent: 25\n",
        false,
        null,
        "{}",
        "{}",
        false,
        null,
        false,
        null,
        null,
        JSON.stringify({
          default_projection: "on_demand",
          markers_tsv: p.markersTsv ?? null,
          cds_tsv: p.cdsTsv ?? null,
        })
      )
    ) as {
      inputs: { trf_mask: unknown };
      annotate: unknown;
      rich_annotate: {
        markers: { name: string; fnv1a64: string } | null;
        cds: { name: string; fnv1a64: string } | null;
        hp_min_run: number;
        default_projection: string;
      } | null;
    };
    expect(prov.inputs.trf_mask).toBeNull();
    expect(prov.annotate).toBeNull();
    expect(prov.rich_annotate).not.toBeNull();
    expect(prov.rich_annotate?.markers?.name).toBe("markers.tsv");
    expect(prov.rich_annotate?.markers?.fnv1a64).toMatch(/^[0-9a-f]{16}$/);
    expect(prov.rich_annotate?.cds?.name).toBe("cds.tsv");
    expect(prov.rich_annotate?.cds?.fnv1a64).toMatch(/^[0-9a-f]{16}$/);
    expect(prov.rich_annotate?.hp_min_run).toBe(5);
    expect(prov.rich_annotate?.default_projection).toBe("on_demand");
  });

  it("normalizes custom amplicon_info without a pool column", () => {
    const raw = "target_name\tfwd_primer\trev_primer\nLOC1\tACGT\tTGCA\nLOC2\tAAAA\tTTTT\n";
    const norm = normalizeCustomAmpliconInfo(raw, "my_pool");
    expect(norm.targetCount).toBe(2);
    expect(norm.locusToPool).toEqual({ LOC1: "my_pool", LOC2: "my_pool" });
    expect(norm.tsv).toContain("LOC1\tACGT\tTGCA\tmy_pool");
  });
});
