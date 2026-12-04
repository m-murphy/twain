/** The worker-side query handlers against the real WASM projection engine. */
import { beforeAll, describe, expect, it } from "vitest";
import * as wasm from "../../ts/wasm/twain_wasm.js";
import { RunOutputCache } from "../src/engine/queryCache";
import { handleQueryMessage } from "../src/engine/queryHandlers";
import type { ResistanceBundle } from "../src/lib/resistanceBundle";
import { BUILTIN_RESISTANCE_PROFILES, resistanceSettingsToFilterPolicyJson } from "../src/lib/resistanceProfiles";

const AA_CALLS =
  "sample\tgene\tgene_id\taa_position\ttarget\thap_id\tref_codon\tcodon\tref_aa\tsensitive_aa\taa\teffect\tupstream_fs\treads\tshare\taln_status\tflags\tsensitive_effect\n" +
  "S1\tcrt\tPF3D7_0709000\t76\tR1\th1\tAAA\tAAA\tK\tK\tK\tsynonymous\tfalse\t97\t0.97\tok\t\tref\n" +
  "S1\tcrt\tPF3D7_0709000\t76\tR1\th2\tAAA\tACA\tK\tK\tT\tmissense\tfalse\t3\t0.03\tok\t\tmissense\n";

const files = { aaCalls: { opfsKey: "aa_calls.tsv.gz", fingerprint: "1:1" } };
const cache = new RunOutputCache(async () => AA_CALLS);
const [standard, , , raw] = BUILTIN_RESISTANCE_PROFILES.map((p) => resistanceSettingsToFilterPolicyJson(p.settings));

beforeAll(async () => {
  const fs = (await import("node:fs" as string)) as { readFileSync(p: URL): Uint8Array };
  wasm.initSync({ module: fs.readFileSync(new URL("../../ts/wasm/twain_wasm_bg.wasm", import.meta.url)) });
});

describe("query handlers with real WASM", () => {
  it("projects the resistance bundle under each profile's policy", async () => {
    const statusUnder = async (policyJson: string) => {
      const r = await handleQueryMessage({ type: "query_resistance_bundle", runId: "r", files, policyJson }, cache, wasm);
      const bundle = JSON.parse(String(r.bundleJson)) as ResistanceBundle;
      return bundle.calls.find((c) => c.gene === "crt" && c.aa_position === 76)?.status;
    };
    expect(await statusUnder(standard!)).toBe("WT");
    expect(await statusUnder(raw!)).toBe("MIXED");
  });

  it("formats the summary export identically to the legacy summary wrapper", async () => {
    const r = await handleQueryMessage(
      { type: "query_project_resistance", runId: "r", files, policyJson: standard!, format: "summary" },
      cache,
      wasm
    );
    expect(r.primaryTsv).toBe(wasm.project_resistance_tsv(AA_CALLS, standard!).primary_tsv);
  });
});
