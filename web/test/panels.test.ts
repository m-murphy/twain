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
  project_resistance_bundle_wasm,
  project_resistance_tsv,
} from "../../ts/wasm/twain_wasm.js";
import {
  buildCustomPanelPayload,
  buildEmbeddedPanel,
  normalizeCustomAmpliconInfo,
  resolvePresetPanel,
  validateCustomAmpliconInfo,
  validateCustomReferenceFasta,
} from "../src/panels/catalog";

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
        const resHeader = res.primary_tsv.split("\n")[0]!;
        expect(resHeader).toBe(
          "sample\tgene\tgene_id\taa_position\tref_aa\tsensitive_aa\tgenotype\tstatus\taa_counts\t" +
            "total_reads\tno_call_reads\tmutant_wsaf\tn_targets\ttargets\tconcordant\tflags\t" +
            "no_call_reason\tconcordance\tmax_delta_wsaf\tartefact_reads\ttarget_breakdown\tcategory\tgroup\ttier"
        );
        expect(res.primary_tsv).toContain("K76K/T\tMIXED\tK:60;T:40\t100\t0\t0.4000");

        const bundleJson = project_resistance_bundle_wasm(
          rich.aa_calls_tsv,
          rich.aa_variants_tsv,
          rich.alleles_tsv,
          rich.haplotypes_tsv,
          JSON.stringify({ min_reads: 5, min_share: 0.01, min_locus_reads: 20 }),
          null,
          null
        );
        const bundle = JSON.parse(bundleJson) as {
          schema_version: number;
          phased_windows: Array<{ window_id: string; status: string; haplotypes: Record<string, number> }>;
        };
        expect(bundle.schema_version).toBe(2);
        const crtWin = bundle.phased_windows.find((w) => w.window_id === "crt_72_76");
        expect(crtWin).toBeDefined();
        expect(crtWin!.status).toBe("MIXED");
        expect(crtWin!.haplotypes.CVMNK).toBeCloseTo(0.6, 4);
        expect(crtWin!.haplotypes.CVIET).toBeCloseTo(0.4, 4);

        expect(() => project_resistance_tsv(rich.aa_calls_tsv, '{"unknown_option":1}')).toThrow(/unknown_option/);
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
        markers_schema_version?: number;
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
    expect(prov.rich_annotate?.markers_schema_version).toBe(2);
  });

  it("emits newly curated markers and baseline-normalized dhps 437 columns via WASM annotate_rich_calls", () => {
    const p = resolvePresetPanel("preset:d1.1+r1.2");
    const refs = parseFastaIds(p.referenceFasta);
    const dhpsLoc = "Pf3D7_08_v3-0549609-0549776";
    const corLoc = "Pf3D7_12_v3-2092558-2092765";
    const ubpLoc = "Pf3D7_01_v3-0194763-0194942";
    const dhps3d7 = refs.get(dhpsLoc)!;
    const dhpsSens = dhps3d7.slice(0, 73) + "GCT" + dhps3d7.slice(76);
    const callsTsv =
      calls_header() +
      `S3D7\t${dhpsLoc}\t${dhps3d7}\t100\t1.0000\t0.0\t50.0\tfalse\t10.0\t0.0\t0.0\t0.0\t0.0\t1.0\t0.0\t\n` +
      `SWT\t${dhpsLoc}\t${dhpsSens}\t100\t1.0000\t0.0\t50.0\tfalse\t10.0\t0.0\t0.0\t0.0\t0.0\t1.0\t0.0\t\n` +
      `S3D7\t${corLoc}\t${refs.get(corLoc)!}\t100\t1.0000\t0.0\t50.0\tfalse\t10.0\t0.0\t0.0\t0.0\t0.0\t1.0\t0.0\t\n` +
      `S3D7\t${ubpLoc}\t${refs.get(ubpLoc)!}\t100\t1.0000\t0.0\t50.0\tfalse\t10.0\t0.0\t0.0\t0.0\t0.0\t1.0\t0.0\t\n`;

    const rich = annotate_rich_calls(
      callsTsv,
      p.referenceFasta,
      p.ampliconInfo,
      p.markersTsv ?? null,
      p.cdsTsv ?? null,
      "{}"
    );
    try {
      expect(rich.aa_calls_tsv.split("\n")[0]).toMatch(/\tsensitive_effect$/);
      expect(rich.aa_haplotypes_tsv.split("\n")[0]).toMatch(/\tsensitive_mhap\tsensitive_effect$/);
      expect(rich.aa_variants_tsv.split("\n")[0]).toMatch(/\tsensitive_aa\tsensitive_effect$/);
      expect(rich.aa_calls_tsv).toContain("S3D7\tdhps\t0810800\t437\t");
      expect(rich.aa_calls_tsv).toMatch(/S3D7\tdhps\t0810800\t437\t.*\tref\tfalse\t100\t.*\tnonsyn/);
      expect(rich.aa_calls_tsv).toMatch(/SWT\tdhps\t0810800\t437\t.*\tnonsyn\tfalse\t100\t.*\twt/);
      expect(rich.aa_haplotypes_tsv).toMatch(/S3D7\tdhps\t.*\tI\/S\/G\tI\/S\/G\tref\t.*\tI\/S\/A\talt/);
      expect(rich.aa_haplotypes_tsv).toMatch(/SWT\tdhps\t.*\tI\/S\/G\tI\/S\/A\talt\t.*\tI\/S\/A\twt/);
      expect(rich.aa_calls_tsv).toContain("coronin\t1251200\t50\t");
      expect(rich.aa_calls_tsv).toContain("ubp1\t0104300\t1525\t");
    } finally {
      rich.free();
    }
  });

  it("normalizes custom amplicon_info without a pool column", () => {
    const raw = "target_name\tfwd_primer\trev_primer\nLOC1\tACGT\tTGCA\nLOC2\tAAAA\tTTTT\n";
    const norm = normalizeCustomAmpliconInfo(raw, "my_pool");
    expect(norm.targetCount).toBe(2);
    expect(norm.locusToPool).toEqual({ LOC1: "my_pool", LOC2: "my_pool" });
    expect(norm.tsv).toContain("LOC1\tACGT\tTGCA\tmy_pool");
  });

  it("rejects malformed custom amplicon_info.tsv and non-FASTA reference files at save time", () => {
    expect(() => validateCustomAmpliconInfo("foo\tbar\nbaz\tqux\n", "bad")).toThrow(/target_name/);
    expect(() => validateCustomAmpliconInfo("target_name\trev_primer\nLOC1\tTGCA\n", "bad")).toThrow(/fwd_primer/);
    expect(() => validateCustomAmpliconInfo("target_name\tfwd_primer\nLOC1\tACGT\n", "bad")).toThrow(/rev_primer/);
    expect(() => validateCustomAmpliconInfo("target_name\tfwd_primer\trev_primer\nLOC1\t1234!\tTGCA\n", "bad")).toThrow(
      /invalid characters/
    );
    expect(() => validateCustomAmpliconInfo("target_name\tfwd_primer\trev_primer\nLOC1\tNNNN\tTGCA\n", "bad")).toThrow(
      /all N/
    );
    // Inosine normalizes to N in Rust (panel.rs:361), so `nNi` is all-N and must be rejected.
    expect(() => validateCustomAmpliconInfo("target_name\tfwd_primer\trev_primer\nLOC1\tnNi\tTGCA\n", "bad")).toThrow(
      /all N/
    );
    expect(() =>
      validateCustomAmpliconInfo("target_name\tfwd_primer\trev_primer\tinsert_start\nLOC1\tACGT\tTGCA\t10\n", "bad")
    ).toThrow(/insert_end/);
    // Discordant coordinates across rows for the same target.
    expect(() =>
      validateCustomAmpliconInfo(
        "target_name\tfwd_primer\trev_primer\tinsert_start\tinsert_end\nLOC1\tACGT\tTGCA\t10\t200\nLOC1\tACGA\tTGCA\t12\t200\n",
        "bad"
      )
    ).toThrow(/disagree on insert coordinates/);
    // Same primer pair listed for two different targets.
    expect(() =>
      validateCustomAmpliconInfo(
        "target_name\tfwd_primer\trev_primer\nLOC1\tACGT\tTGCA\nLOC2\tACGT\tTGCA\n",
        "bad"
      )
    ).toThrow(/listed for both/);

    expect(() => validateCustomReferenceFasta("NOT A FASTA FILE\n12345!!!", ["LOC1"])).toThrow(/FASTA format/);
    expect(() => validateCustomReferenceFasta(">LOC1\n12345!!!\n", ["LOC1"])).toThrow(/invalid characters/);
    expect(() => validateCustomReferenceFasta(">LOC1\n\n", ["LOC1"])).toThrow(/empty sequence/);
    expect(() => validateCustomReferenceFasta(">OTHER\nACGTACGT\n", ["LOC1"])).toThrow(/no sequences matching/);
    // Lowercase / soft-masked FASTA is accepted.
    expect(() => validateCustomReferenceFasta(">LOC1\nacgtACGTnn\n", ["LOC1"])).not.toThrow();
  });

  it("accepts space-delimited custom panels, preserves multi-primer variant rows, and keeps legacy panels loadable", () => {
    const spaceDelim =
      "target_name  fwd_primer  rev_primer  \n" +
      "LOC1  ACGT  TGCA\n" +
      "LOC1  ACGA  TGCA\n" +
      "LOC2  AAAA  TTTT\n";
    const validated = validateCustomAmpliconInfo(spaceDelim, "my_pool");
    expect(validated.targetCount).toBe(2);
    const dataRows = validated.tsv.trim().split("\n").slice(1);
    expect(dataRows).toHaveLength(3);
    expect(dataRows[0]).toContain("ACGT");
    expect(dataRows[1]).toContain("ACGA");

    // Legacy custom panels stored before strict save validation (e.g. `amplicon` column) still load.
    const legacy = buildCustomPanelPayload({
      id: "custom:legacy_1",
      name: "Legacy Panel",
      targetCount: 1,
      ampliconInfo: "amplicon\tfwd_primer\trev_primer\nLOC1\tACGT\tTGCA\n",
      referenceFasta: ">LOC1\nACGTACGT\n",
      createdAt: 0,
    });
    expect(legacy.targetCount).toBe(1);
    expect(legacy.locusToPool).toEqual({ LOC1: "Legacy Panel" });
  });
});
