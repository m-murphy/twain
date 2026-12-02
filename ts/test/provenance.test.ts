import { describe, expect, it } from "vitest";
import { createNodeRunner } from "../src/node.js";

function revcomp(s: string): string {
  const map: Record<string, string> = { A: "T", C: "G", G: "C", T: "A" };
  let out = "";
  for (let i = s.length - 1; i >= 0; i--) {
    out += map[s[i]!] ?? s[i]!;
  }
  return out;
}

function makeFastqBytes(
  fwdPrimer: string,
  revPrimer: string,
  insert: string,
  copies: number
): { r1: Uint8Array; r2: Uint8Array } {
  const r1Seq = fwdPrimer + insert.slice(0, 50);
  const r2Seq = revPrimer + revcomp(insert.slice(20));
  const q1 = "I".repeat(r1Seq.length);
  const q2 = "I".repeat(r2Seq.length);
  let r1 = "";
  let r2 = "";
  for (let i = 0; i < copies; i++) {
    r1 += `@read_${i}/1\n${r1Seq}\n+\n${q1}\n`;
    r2 += `@read_${i}/2\n${r2Seq}\n+\n${q2}\n`;
  }
  const enc = new TextEncoder();
  return { r1: enc.encode(r1), r2: enc.encode(r2) };
}

describe("twain-ts PlateResult.provenance", () => {
  it("records deterministic resolved parameters and hashes across runPlate() and recall()", async () => {
    const fwdPrimer = "ACGTACGTACGT";
    const revPrimer = "TGCATGCATGCA";
    const insertFull = "GCTGACTGACTGACGTACGTTTAGCCATGACGTTAGCAGTCCATGGATCAAGTCCATGCGATCGATCGAT";
    const insertTrimmed = insertFull.slice(1, -1);
    const ampliconInfoTsv = `target_name\tfwd_primer\trev_primer\tpool\nLOC1\t${fwdPrimer}\t${revPrimer}\t1A\n`;
    const referenceFasta = `>LOC1\n${insertTrimmed}\n`;
    const trfMaskFasta = `>LOC1\n${insertTrimmed.slice(0, 10)}NNN${insertTrimmed.slice(13)}\n`;
    const dbTsv = `# twain allele database snapshot\n# content_hash: deadbeefcafebabe\nlocus\tseq\tmajor_samples\tmajor_runs\tlow_samples\tlocus_samples\tlog10_odds\nLOC1\t${insertTrimmed}\t5\t2\t0\t5\t0.778\n`;

    const s1 = makeFastqBytes(fwdPrimer, revPrimer, insertFull, 120);
    const s2 = makeFastqBytes(fwdPrimer, revPrimer, insertFull, 120);

    const runner = await createNodeRunner();
    const session = await runner.runPlate({
      runName: "TS_PROV",
      samples: [
        { sample: "S2", r1: s2.r1, r2: s2.r2, density: 500 },
        { sample: "S1", r1: s1.r1, r2: s1.r2, density: 1000 },
      ],
      panel: { ampliconInfoTsv, referenceFasta, trfMaskFasta },
      dbTsv,
      demux: { minLen: 20, chemistry: "2colour", maxEe: 4 },
      call: { log10p: 4.5, kappa: 0.15, minParent: 25 },
      contamination: { plateMatch: true },
      annotate: { alignmentThreshold: 10, homopolymerThreshold: 6 },
    });

    try {
      const p = session.result.provenance;
      expect(p.schema_version).toBe(2);
      expect(p.run).toBe("TS_PROV");
      expect(p.twain.version).toBeTruthy();
      expect(p.twain.pass1_version).toBe("5");
      expect(p.inputs.amplicon_info.fnv1a64).toHaveLength(16);
      expect(p.inputs.reference.fnv1a64).toHaveLength(16);
      expect(p.inputs.trf_mask?.fnv1a64).toHaveLength(16);
      expect(p.inputs.densities_fnv1a64).toHaveLength(16);
      expect(p.inputs.calibration.pinned).toBe(false);
      expect(p.inputs.calibration.leave_one_out).toBe(true);
      expect(p.inputs.calibration.samples).toBe(2);
      expect(p.inputs.calibration.min_parent).toBe(25);
      expect(p.inputs.calibration.content_hash).toHaveLength(16);
      expect(p.inputs.db).toEqual({ name: "db.tsv", content_hash: "deadbeefcafebabe" });
      expect(p.demux).toEqual({ chemistry: "2colour", primer_errors: 1, min_len: 20, quality: 20, rm_phix: true });
      expect(p.pass1).toEqual({ max_ee: 4 });
      for (const d of session.result.demuxSummaries) {
        expect(d.filteredPairs).toBe(120);
        expect(d.nextseqUsed).toBe(true);
        expect(d.chemistrySource).toBe("explicit");
      }
      expect(p.call.model?.log10p).toBe(4.5);
      expect(p.call.model?.jackpot?.kappa).toBe(0.15);
      expect(p.call.contamination?.plate_match).toBe(true);
      expect(p.annotate?.homopolymer_threshold).toBe(6);

      // Explicit homopolymerThreshold: null disables homopolymer masking and records null in provenance
      const recalledNoHp = await session.recall({
        annotate: { alignmentThreshold: 10, homopolymerThreshold: null },
      });
      expect(recalledNoHp.provenance.annotate?.masking).toBe(true);
      expect(recalledNoHp.provenance.annotate?.homopolymer_threshold).toBeNull();

      // recall() updates call/db/annotate provenance while preserving demux + calibration provenance
      const recalled = await session.recall({
        dbTsv: null,
        call: { log10p: 6.0, minParent: 25 },
        annotate: false,
      });
      const p2 = recalled.provenance;
      expect(p2.demux).toEqual(p.demux);
      expect(p2.pass1).toEqual(p.pass1);
      expect(p2.inputs.calibration).toEqual(p.inputs.calibration);
      expect(p2.inputs.db).toBeNull();
      expect(p2.inputs.trf_mask).toBeNull();
      expect(p2.call.model?.log10p).toBe(6.0);
      expect(p2.annotate).toBeNull();
    } finally {
      await session.dispose();
      runner.terminate();
    }
  });
});
