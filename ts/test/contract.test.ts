import { describe, expect, it } from "vitest";
import { demux_and_merge_stream } from "../wasm/twain_wasm.js";
import { parseDemuxSummary } from "../src/index.js";
import { initNodeWasm } from "../src/node.js";

const AMPLICON_INFO = "target_name\tfwd_primer\trev_primer\tpool\nLOC1\tACGTACGTACGT\tTGCATGCATGCA\t1A\n";

function emptyReader(): (offset: number, length: number) => Uint8Array {
  return () => new Uint8Array(0);
}

function runDemux(optionsJson: string | null) {
  const out = demux_and_merge_stream(emptyReader(), emptyReader(), "S1", AMPLICON_INFO, null, optionsJson);
  try {
    return parseDemuxSummary("S1", out.summary_json);
  } finally {
    out.free();
  }
}

describe("WASM demux options contract", () => {
  it("rejects removed option keys (deny_unknown_fields reaches TS callers)", async () => {
    await initNodeWasm();
    expect(() => runDemux('{"nextseq":true}')).toThrow(/nextseq/);
  });

  it("accepts the documented option keys and returns a summary parseDemuxSummary accepts", async () => {
    await initNodeWasm();
    const summary = runDemux(
      '{"chemistry":"4colour","primer_errors":1,"quality":20,"min_len":50,"max_ee":3,"keep_phix":false}'
    );
    expect(summary.inputPairs).toBe(0);
    expect(summary.nextseqUsed).toBe(false);
    expect(summary.chemistrySource).toBe("explicit");
  });
});
