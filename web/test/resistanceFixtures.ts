import type * as WasmModule from "../../ts/wasm/twain_wasm.js";
import { RunOutputCache } from "../src/engine/queryCache";
import { handleQueryMessage, type QueryWorkerPayload } from "../src/engine/queryHandlers";
import type { CallStatus, ProfileState, ResistanceCall, SampleProfileCall } from "../src/lib/resistanceBundle";
import { getProfileDef } from "../src/panels/resistanceCatalog";

export function call(
  sample: string,
  marker: string,
  status: CallStatus,
  freqs: Record<string, number> = {},
  extra: Partial<ResistanceCall> = {}
): ResistanceCall {
  const [gene, pos] = marker.split(":") as [string, string];
  const sens = extra.sensitive_aa ?? "K";
  const total = Object.keys(freqs).length > 0 ? 100 : 0;
  return {
    sample,
    gene,
    gene_id: gene,
    plasmodb_id: gene,
    aa_position: Number(pos),
    ref_aa: sens,
    sensitive_aa: sens,
    genotype: ".",
    status,
    aa_counts: ".",
    allele_freqs: freqs,
    allele_reads: Object.fromEntries(Object.entries(freqs).map(([a, f]) => [a, Math.round(f * total)])),
    total_reads: total,
    artefact_reads: 0,
    no_call_reads: 0,
    pre_filter_reads: total,
    mutant_wsaf: total > 0 ? 1 - (freqs[sens] ?? 0) : null,
    n_targets: 1,
    targets: ["T1"],
    concordant: true,
    concordance: total > 0 ? "single_target" : "na",
    max_delta_wsaf: null,
    wsaf_divergent: false,
    no_call_reason: "",
    target_breakdown: "",
    flags: [],
    category: "drug_resistance",
    group: "cq_aq",
    tier: ".",
    ...extra,
  };
}

export function profCall(
  sample: string,
  profile_id: string,
  state: ProfileState,
  extra: Partial<SampleProfileCall> = {}
): SampleProfileCall {
  const def = getProfileDef(profile_id);
  return {
    sample,
    profile_id,
    label: extra.label ?? def?.label ?? profile_id,
    drug_group: extra.drug_group ?? def?.drug_group ?? "sp",
    kind: extra.kind ?? def?.kind ?? "and",
    state,
    phasing_basis:
      extra.phasing_basis ??
      (state === "CONFIRMED"
        ? "monoclonal"
        : state === "POSSIBLE"
          ? "ambiguous"
          : state === "ABSENT"
            ? "absent"
            : "incomplete"),
    is_complete: extra.is_complete ?? state !== "INCOMPLETE",
    w_min_cis: extra.w_min_cis ?? (state === "CONFIRMED" ? 1 : state === "ABSENT" ? 0 : null),
    w_max_cis: extra.w_max_cis ?? (state === "CONFIRMED" ? 1 : state === "ABSENT" ? 0 : null),
    n_units: extra.n_units ?? 4,
    n_mixed_units: extra.n_mixed_units ?? (state === "POSSIBLE" ? 2 : 0),
    missing_units: extra.missing_units ?? (state === "INCOMPLETE" ? ["dhps:540"] : []),
    component_wsafs: extra.component_wsafs ?? {},
    flags: extra.flags ?? [],
    ...extra,
  };
}

let wasmInitialized = false;

export async function initTestWasm(wasmMod: Pick<typeof WasmModule, "initSync">): Promise<void> {
  if (wasmInitialized) return;
  const fs = (await import("node:fs" as string)) as { readFileSync(p: URL): Uint8Array };
  wasmMod.initSync({ module: fs.readFileSync(new URL("../../ts/wasm/twain_wasm_bg.wasm", import.meta.url)) });
  wasmInitialized = true;
}

export function createRealWasmWorkerClass(
  readFile: (runId: string, opfsKey: string) => string | undefined,
  wasmMod: typeof WasmModule,
  onSpawn?: () => void
) {
  return class RealWasmFakeWorker {
    readonly cache = new RunOutputCache(async (runId, key) => {
      const text = readFile(runId, key);
      if (text === undefined) throw new Error(`missing OPFS file ${runId}/${key}`);
      return text;
    });
    terminated = false;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: ((ev: { message: string }) => void) | null = null;
    constructor() {
      onSpawn?.();
    }
    postMessage(msg: QueryWorkerPayload & { id: number }): void {
      if (this.terminated || (msg as { type: string }).type === "cancel") return;
      handleQueryMessage(msg, this.cache, wasmMod).then(
        (fields) => !this.terminated && this.onmessage?.({ data: { id: msg.id, ok: true, ...fields, wasmMemoryBytes: 1024 } }),
        (e: unknown) =>
          !this.terminated &&
          this.onmessage?.({ data: { id: msg.id, ok: false, error: e instanceof Error ? e.message : String(e) } })
      );
    }
    terminate(): void {
      this.terminated = true;
    }
  };
}
