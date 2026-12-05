/**
 * Shared lazy hook: projects a run's resistance bundle through the warm query worker.
 *
 * - Re-projects only when the run's `aa_calls.tsv`, the calling policy JSON (minus
 *   `profileDenominator`, see `resistanceSettingsToBundlePolicyJson`), or the stable sample
 *   context changes. Aggregation settings, QC verdicts and the brush never re-project.
 * - Calling edits are debounced (150 ms) and latest-wins on the `resistance-tab` channel.
 * - The previous bundle stays visible while re-projecting (`reprojecting = true`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { queryResistanceBundle } from "../../engine/queryWorker";
import { readRunOutputText } from "../../storage/opfs";
import type { ResistanceBundle, ResistanceCall } from "../resistanceBundle";
import { resistanceSettingsToBundlePolicyJson, type ResistanceFilterSettings } from "../resistanceProfiles";
import type { RunRecord, SampleMeta } from "../../types";
import { buildResistanceQueryInputs, markersSchemaVersionFromProvenance, type BundleSampleInput } from "./bundleInputs";

export const RESISTANCE_REPROJECT_DEBOUNCE_MS = 150;
export const RESISTANCE_QUERY_CHANNEL = "resistance-tab";

export type ResistanceBundleStatus = "idle" | "loading" | "ready" | "error" | "unavailable";

export interface ResistanceBundleState {
  status: ResistanceBundleStatus;
  unavailableReason?: "no_aa_outputs";
  /** Last successful bundle for this run (kept while re-projecting). */
  bundle: ResistanceBundle | null;
  calls: readonly ResistanceCall[];
  projectionMs: number | null;
  reprojecting: boolean;
  error: string | null;
  /** `rich_annotate.markers_schema_version` from provenance (`null` = pre-v2 curated table or unknown). */
  markersSchemaVersion: number | null;
  retry: () => void;
}

export interface UseResistanceBundleOptions {
  /** Only project when true (Resistance tab visible or an inspector needs it). */
  enabled: boolean;
  samples: readonly BundleSampleInput[];
  sampleMeta: Readonly<Record<string, SampleMeta | undefined>>;
}

type Run = Pick<RunRecord, "id" | "outputs">;

const EMPTY: readonly ResistanceCall[] = [];

export function useResistanceBundle(
  run: Run,
  settings: ResistanceFilterSettings,
  opts: UseResistanceBundleOptions
): ResistanceBundleState {
  const aaCalls = run.outputs.find((o) => o.fileName === "aa_calls.tsv");
  const provenance = run.outputs.find((o) => o.fileName === "provenance.json");
  const filesKey = aaCalls ? `${aaCalls.opfsKey}:${aaCalls.rawBytes}:${aaCalls.compressedBytes}` : null;
  // Keep all marker categories in the interactive tab's warm bundle so category checkboxes
  // toggle instantaneously without re-projecting and `liveCounts.categories` stays accurate, and
  // pin `profile_denominator` (recomputed in TS) so the denominator toggle never re-projects. The
  // effect keys on the JSON string, so aggregation-only edits produce an identical policy.
  const policyJson = useMemo(() => resistanceSettingsToBundlePolicyJson(settings), [settings]);
  const inputs = useMemo(() => buildResistanceQueryInputs(opts.samples, opts.sampleMeta), [opts.samples, opts.sampleMeta]);
  const inputsRef = useRef(inputs);
  inputsRef.current = inputs;
  const runRef = useRef(run);
  runRef.current = run;

  const [bundle, setBundle] = useState<ResistanceBundle | null>(null);
  const [bundleRunId, setBundleRunId] = useState<string | null>(null);
  const [projectionMs, setProjectionMs] = useState<number | null>(null);
  const [inFlight, setInFlight] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [markersSchemaVersion, setMarkersSchemaVersion] = useState<number | null>(null);
  const hasBundle = useRef(false);
  hasBundle.current = bundle !== null && bundleRunId === run.id;

  useEffect(() => {
    if (!opts.enabled || !filesKey) return;
    const ctrl = new AbortController();
    setInFlight(true);
    setError(null);
    // First load of a run projects immediately; live edits on a shown bundle are debounced.
    const delay = hasBundle.current ? RESISTANCE_REPROJECT_DEBOUNCE_MS : 0;
    const timer = setTimeout(() => {
      const { universe, cohort } = inputsRef.current;
      queryResistanceBundle(runRef.current, { policyJson }, { channel: RESISTANCE_QUERY_CHANNEL, signal: ctrl.signal, universe, cohort })
        .then((res) => {
          if (ctrl.signal.aborted) return;
          setBundle(res.bundle);
          setBundleRunId(runRef.current.id);
          setProjectionMs(res.ms);
          setInFlight(false);
        })
        .catch((err: unknown) => {
          if (ctrl.signal.aborted || (err instanceof Error && err.name === "AbortError")) return;
          setError(err instanceof Error ? err.message : String(err));
          setInFlight(false);
        });
    }, delay);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [opts.enabled, run.id, filesKey, policyJson, inputs.key, nonce]);

  const provenanceKey = provenance ? `${provenance.opfsKey}:${provenance.rawBytes}` : null;
  useEffect(() => {
    if (!opts.enabled) return;
    let cancelled = false;
    setMarkersSchemaVersion(null);
    if (!provenance) return;
    readRunOutputText(run.id, provenance.opfsKey)
      .then((text) => {
        if (!cancelled) setMarkersSchemaVersion(markersSchemaVersionFromProvenance(text));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [opts.enabled, run.id, provenanceKey]);

  const retry = useCallback(() => setNonce((n) => n + 1), []);

  const shown = bundleRunId === run.id ? bundle : null;
  let status: ResistanceBundleStatus;
  if (!filesKey) status = "unavailable";
  else if (!opts.enabled && !shown) status = "idle";
  else if (error) status = "error";
  else if (shown) status = "ready";
  else status = "loading";

  return {
    status,
    unavailableReason: filesKey ? undefined : "no_aa_outputs",
    bundle: shown,
    calls: shown?.calls ?? EMPTY,
    projectionMs: shown ? projectionMs : null,
    reprojecting: Boolean(shown) && inFlight,
    error,
    markersSchemaVersion,
    retry,
  };
}
