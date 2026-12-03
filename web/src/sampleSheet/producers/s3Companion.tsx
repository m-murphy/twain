import { useState, useSyncExternalStore } from "react";
import { Database, Loader2 } from "lucide-react";
import { fetchRemoteText } from "../../lib/cloud/remoteText";
import { isOriginAllowed } from "../../lib/csp/allowed";
import s3Resolver from "../../lib/remote/resolvers/s3";
import { detectCompanionSheets, loadCompanionPreview, type CompanionDeps } from "../../lib/s3/companionDetection";
import type { CompanionCandidate, CompanionReason } from "../../lib/s3/companionSheets";
import { companionSheetStore, type CompanionSheetStore } from "../../lib/s3/companionStore";
import { s3CredentialSession } from "../../lib/s3/credentialSession";
import { newLayerId } from "../../lib/sampleSheetMerge";
import type { SampleSheetAddActionProps, SampleSheetProducer } from "../types";

/** Source tab id of the Cloud storage tab (see `src/sources/tabs/cloud.tsx`). */
const CLOUD_TAB_ID = "cloud";

export interface S3CompanionProducerDeps {
  store: CompanionSheetStore;
  /** Detection dependencies for a connection, or `null` when this tab no longer holds its keys. */
  depsFor(connectionId: string): CompanionDeps | null;
}

function defaultDepsFor(connectionId: string): CompanionDeps | null {
  const client = s3CredentialSession.getClient(connectionId);
  if (!client) return null;
  return {
    client,
    resolver: s3Resolver,
    fetchText: (target, signal) => fetchRemoteText(target, { isAllowed: (url) => isOriginAllowed(url), signal }),
  };
}

const REASON_LABEL: Record<CompanionReason, string> = {
  illumina: "Illumina sample sheet",
  "sample-sheet": "sample sheet",
  "plate-map": "plate map",
  "sheet-like": "sheet",
  table: "table",
};

function optionLabel(c: CompanionCandidate, matched?: { matched: number; total: number }): string {
  const where = c.location === "prefix" ? "staged folder" : "parent folder";
  const counts = matched ? ` · ${matched.matched}/${matched.total} rows match` : "";
  return `${c.fileName} (${REASON_LABEL[c.reason]}, ${where})${counts}`;
}

/**
 * "From bucket" control: lists every candidate the last bucket staging found, so the user can pick
 * a different one than the proposed sheet. Picking one is the confirmation, so it is added as an
 * active layer (it merges exactly like an uploaded sheet).
 */
function makeCompanionPicker({ store, depsFor }: S3CompanionProducerDeps) {
  return function S3CompanionPicker({ stagedSampleIds, addLayers, onError }: SampleSheetAddActionProps) {
    useSyncExternalStore(store.subscribe, store.snapshot);
    const state = store.current(stagedSampleIds);
    const [choice, setChoice] = useState<string>("");
    const [loading, setLoading] = useState(false);

    if (!state) return null;
    if (state.status === "searching") {
      return (
        <span className="btn sm ghost" aria-live="polite">
          <Loader2 size={13} className="spin" /> Looking for sample sheets in the bucket…
        </span>
      );
    }
    if (state.candidates.length === 0) return null;
    const selectedKey = state.candidates.some((c) => c.key === choice) ? choice : state.candidates[0]!.key;

    async function add() {
      const s = store.current(stagedSampleIds);
      const candidate = s?.candidates.find((c) => c.key === selectedKey);
      if (!s || !candidate) return;
      let preview = s.previews[candidate.key];
      if (!preview?.layer) {
        const deps = depsFor(s.search.connectionId);
        if (!deps) {
          onError("The bucket connection is gone. Reconnect in Cloud storage → S3-compatible bucket and stage again.");
          return;
        }
        setLoading(true);
        try {
          preview = await loadCompanionPreview(s.search, candidate, deps);
          store.addPreview(s.search, preview);
        } finally {
          setLoading(false);
        }
      }
      if (!preview.layer) {
        onError(preview.error ?? `No sample rows found in ${candidate.fileName}.`);
        return;
      }
      addLayers([{ ...preview.layer, id: newLayerId(), proposed: false }]);
    }

    return (
      <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
        <select
          className="bs-input"
          style={{ maxWidth: 340 }}
          aria-label="Sample sheets found in the bucket"
          value={selectedKey}
          onChange={(e) => setChoice(e.target.value)}
        >
          {state.candidates.map((c) => {
            const p = state.previews[c.key];
            return (
              <option key={c.key} value={c.key}>
                {optionLabel(c, p?.layer ? p : undefined)}
              </option>
            );
          })}
        </select>
        <button
          type="button"
          className="btn sm"
          disabled={loading}
          title="Download this sheet from the bucket and add it as a sample-sheet layer"
          onClick={() => void add().catch((err: unknown) => onError(err instanceof Error ? err.message : String(err)))}
        >
          {loading ? <Loader2 size={13} className="spin" /> : <Database size={13} />} Add from bucket (
          {state.candidates.length})
        </button>
      </span>
    );
  };
}

/**
 * Looks for a companion sample sheet next to FASTQs staged from an S3-compatible bucket (the staged
 * folder and its parent), proposes the best match as an `s3-companion` layer for the user to
 * accept or drop, and offers the other candidates through its "Add from bucket" control.
 */
export function createS3CompanionProducer(deps: S3CompanionProducerDeps): SampleSheetProducer {
  const { store, depsFor } = deps;
  return {
    kind: "s3-companion",
    label: "S3 bucket",
    order: 60,
    available: () => true,
    addAction: makeCompanionPicker(deps),
    async onStaged(ctx) {
      const search = store.claim(ctx.stagedSampleIds);
      if (!search || ctx.matchSource !== CLOUD_TAB_ID || ctx.signal.aborted) return;
      const detectDeps = depsFor(search.connectionId);
      if (!detectDeps) return;
      store.update({ search, status: "searching", candidates: [], previews: {} });
      try {
        const result = await detectCompanionSheets(search, detectDeps, { signal: ctx.signal });
        if (ctx.signal.aborted) return;
        store.update({
          search,
          status: "done",
          candidates: result.candidates,
          previews: Object.fromEntries(result.previews.map((p) => [p.candidate.key, p])),
        });
        if (result.best?.layer) ctx.proposeLayer(result.best.layer);
      } catch (err) {
        if (ctx.signal.aborted) return;
        store.update({ search, status: "failed", candidates: [], previews: {}, error: err instanceof Error ? err.message : String(err) });
      }
    },
  };
}

export default createS3CompanionProducer({ store: companionSheetStore, depsFor: defaultDepsFor });
