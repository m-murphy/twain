/**
 * The JS prevalence the tab renders (`computeAllelePrevalence`) must equal the Rust engine's own
 * `allele_prevalence` (the source of the prevalence TSV export) for the same calls and cohort.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { initSync, project_resistance_bundle_wasm } from "../../ts/wasm/twain_wasm.js";
import { computeAllelePrevalence } from "../src/lib/resistance/aggregate";
import { buildResistanceQueryInputs } from "../src/lib/resistance/bundleInputs";
import type { ResistanceBundle } from "../src/lib/resistanceBundle";

const HEADER =
  "sample\tgene\tgene_id\taa_position\ttarget\thap_id\tref_codon\tcodon\tref_aa\tsensitive_aa\taa\teffect\tupstream_fs\treads\tshare\taln_status\tflags\tsensitive_effect\n";
const row = (sample: string, gene: string, gid: string, pos: number, refAa: string, sens: string, aa: string, reads: number, hap: string) =>
  `${sample}\t${gene}\t${gid}\t${pos}\tT1\t${hap}\tAAA\tAAA\t${refAa}\t${sens}\t${aa}\t${aa === sens ? "synonymous" : "missense"}\tfalse\t${reads}\t0.5\tok\t\t${aa === sens ? "ref" : "missense"}\n`;
const crt = (s: string, aa: string, reads: number, hap = `h${aa}`) => row(s, "crt", "PF3D7_0709000", 76, "K", "K", aa, reads, hap);
const dhps = (s: string, aa: string, reads: number, hap = `h${aa}`) => row(s, "dhps", "PF3D7_0810800", 613, "A", "A", aa, reads, hap);

const AA_CALLS =
  HEADER +
  crt("S1", "K", 60) +
  crt("S1", "T", 40) + // MIXED
  crt("S2", "T", 100) + // MUT
  crt("S3", "K", 100) + // WT
  crt("S4", "K", 5) + // NO_CALL (low depth)
  dhps("S1", "S", 70) +
  dhps("S1", "T", 30) + // POLY_MUT
  dhps("S2", "A", 100) + // WT
  dhps("S3", "S", 100) + // MUT
  crt("POS", "T", 100); // control, never in the cohort

beforeAll(async () => {
  const fs = (await import("node:fs" as string)) as { readFileSync(p: URL): Uint8Array };
  initSync({ module: fs.readFileSync(new URL("../../ts/wasm/twain_wasm_bg.wasm", import.meta.url)) });
});

describe("JS prevalence ↔ Rust allele_prevalence parity", () => {
  it("matches counts, Wilson CIs and naive frequencies row for row", () => {
    const samples = [
      { sample: "S1", role: "sample" as const },
      { sample: "S2", role: "sample" as const },
      { sample: "S3", role: "sample" as const },
      { sample: "S4", role: "sample" as const },
      { sample: "S5", role: "sample" as const }, // no rows at all: universe NO_CALL
      { sample: "POS", role: "pos" as const },
    ];
    const { universe, cohort } = buildResistanceQueryInputs(samples, {});
    const policy = JSON.stringify({ min_reads: 0, min_share: 0, min_locus_reads: 20 });
    const bundle = JSON.parse(
      project_resistance_bundle_wasm(AA_CALLS, null, null, null, policy, JSON.stringify(universe), JSON.stringify(cohort))
    ) as ResistanceBundle;

    expect(bundle.calls.find((c) => c.sample === "S1" && c.gene === "dhps")!.status).toBe("POLY_MUT");
    expect(bundle.calls.find((c) => c.sample === "S4" && c.gene === "crt")!.status).toBe("NO_CALL");

    const js = computeAllelePrevalence(bundle.calls, {
      cohort: new Set(["S1", "S2", "S3", "S4", "S5"]),
      convention: "carrier",
      categories: ["drug_resistance", "vaccine_antigen", "background"],
    });
    const rust = bundle.allele_prevalence.filter((r) => r.stratum_key === "all");
    expect(js.length).toBe(rust.length);
    expect(js.length).toBeGreaterThan(0);
    for (const r of rust) {
      const j = js.find((x) => x.gene === r.gene && x.aaPosition === r.aa_position && x.allele === r.allele);
      expect(j, `${r.gene}:${r.aa_position}:${r.allele}`).toBeDefined();
      expect([j!.nEligible, j!.nGenotyped, j!.nArtefact, j!.nNoCall]).toEqual([r.n_eligible, r.n_genotyped, r.n_artefact, r.n_no_call]);
      expect([j!.pure, j!.mixed, j!.other, j!.wt, j!.nSingle, j!.pureSingle]).toEqual([r.k_pure, r.k_mixed, r.k_other, r.k_wt, r.n_single, r.k_pure_single]);
      expect(j!.k).toBe(r.k_any);
      expect(j!.ci?.[0] ?? null).toBeCloseTo(r.any_lo ?? NaN, 9);
      expect(j!.ci?.[1] ?? null).toBeCloseTo(r.any_hi ?? NaN, 9);
      expect(j!.meanWsaf ?? null).toBeCloseTo(r.mean_wsaf ?? NaN, 9);
      expect(j!.nMono).toBe(r.n_mono);
      expect(j!.monoclonalFreq ?? null).toBeCloseTo(r.monoclonal_freq ?? NaN, 9);
      expect(j!.alleleRole).toBe(r.allele_role);
    }
  });
});
