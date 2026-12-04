import type { RunQcSummary, RunRecord, SampleQcRow } from "../../src/types";

function sampleRow(patch: Partial<SampleQcRow> & Pick<SampleQcRow, "sample">): SampleQcRow {
  return {
    role: "sample",
    inputPairs: 0,
    mergedPairs: 0,
    lociCalled: 0,
    lociTotal: 0,
    totalCalls: 0,
    minorCalls: 0,
    medianDepth: 0,
    genomes: 0,
    damage: 0,
    moi: 0,
    flagCount: 0,
    flagTypes: [],
    status: "pass",
    ...patch,
  };
}

/** QC summary evaluated under a fixture profile (only the fields the exports read matter). */
export function fixtureQc(): RunQcSummary {
  return {
    samples: [
      sampleRow({
        sample: "S1",
        plate: "P1",
        well: "A1",
        status: "pass",
        statusLabel: "Pass",
        inputPairs: 1000,
        lociCalled: 160,
        lociTotal: 165,
        medianDepth: 250,
        genomes: 123.456,
        moi: 2,
        flagCount: 1,
        flagTypes: ["crosstalk", "chimera"],
      }),
      sampleRow({
        sample: "NTC1",
        role: "neg",
        status: "neg-ok",
        inputPairs: 12,
        lociCalled: 0,
        lociTotal: 165,
        medianDepth: 0,
        genomes: Number.NaN,
        moi: 3,
      }),
    ],
  } as unknown as RunQcSummary;
}

export function fixtureRun(patch: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run_1700000000000_abcde",
    name: "Plate7",
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
    status: "completed",
    panel: { id: "mad4hatter", label: "MAD4HatTeR", pools: ["1A", "2"], targetCount: 165, isCustom: false },
    prior: null,
    options: {
      chemistry: "auto",
      log10p: 5,
      dbWeight: 1,
      kappa: 0.03,
      minReads: 3,
      minShare: 0.005,
      minParent: 50,
      contamination: true,
      plateMatch: false,
      annotate: true,
      keepEvidence: true,
      workers: 4,
      negativePatterns: ["ntc"],
    },
    sampleNames: ["S1", "NTC1"],
    sampleMeta: { S1: { sample: "S1", plate: "P1", well: "A1" } },
    hasEvidenceCache: true,
    evidenceBytes: 20,
    demuxSummaries: [
      { sample: "S1", dropped_primer_dimer: 12, pairs_merged: 900, pairs_joined: 40, pairs_dropped_ee: 30, pairs_dropped_n: 5 },
    ] as unknown as RunRecord["demuxSummaries"],
    callSummaries: [],
    contamSummary: null,
    qc: fixtureQc(),
    outputs: [
      "calibration.tsv",
      "samples.tsv",
      "calls.tsv",
      "allele_data.txt",
      "allele_data_collapsed.txt",
      "provenance.json",
      "db_bundle.tsv",
    ].map((fileName) => ({ fileName, opfsKey: `${fileName}.gz`, rawBytes: fileName.length, compressedBytes: 5 })),
    timingsMs: { demux: 1, calibrate: 1, call: 1, contam: 1, annotate: 1, total: 5 },
    peakWasmMemoryBytes: 1024,
    recallCount: 0,
    telemetry: { secretTelemetryMarker: true } as unknown as RunRecord["telemetry"],
    ...patch,
  };
}

/** In-memory stand-in for OPFS: each output's bytes are its file name; evidence is `tpe1:<sample>`. */
export function memoryReader(run: RunRecord) {
  const enc = new TextEncoder();
  const reads: string[] = [];
  const outputs = new Map(run.outputs.map((o) => [o.opfsKey, enc.encode(o.fileName)]));
  const evidence = new Map(run.sampleNames.map((s) => [s, enc.encode(`tpe1:${s}`)]));
  return {
    reads,
    outputs,
    evidence,
    reader: {
      async readOutput(opfsKey: string): Promise<Uint8Array> {
        reads.push(`output:${opfsKey}`);
        const b = outputs.get(opfsKey);
        if (!b) throw new Error(`missing ${opfsKey}`);
        return b;
      },
      async readEvidence(sample: string): Promise<Uint8Array> {
        reads.push(`evidence:${sample}`);
        const b = evidence.get(sample);
        if (!b) throw new Error(`missing evidence ${sample}`);
        return b;
      },
    },
  };
}
