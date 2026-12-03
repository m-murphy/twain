import { useSyncExternalStore } from "react";
import { AlertTriangle, Cloud, Loader2, RefreshCw } from "lucide-react";
import { loadBaseSpaceSession, type BaseSpaceSession } from "../../lib/basespace";
import {
  discoverBaseSpaceSampleSheets,
  type BaseSpaceSheetGroup,
  type BaseSpaceSheetOutcome,
  type StagedBaseSpaceDataset,
} from "../../lib/basespaceSampleSheet";
import { illuminaSampleSheetLayer } from "../../lib/illuminaSampleSheet";
import type { SampleSheetLayer } from "../../lib/sampleSheetMerge";
import { isRemoteFastq, type MatchedFastqPair } from "../../types";
import type { SampleSheetProducer, SampleSheetStagingContext } from "../types";

/** What the panel shows for one group of staged datasets after discovery. */
export type BaseSpaceSheetGroupStatus =
  | (BaseSpaceSheetGroup & { status: "found"; label: string; layerId: string })
  | Exclude<BaseSpaceSheetOutcome, { status: "found" }>;

export type BaseSpaceSheetStatus =
  | { state: "idle" }
  | { state: "searching" }
  | { state: "done"; groups: BaseSpaceSheetGroupStatus[] }
  | { state: "error"; message: string };

export interface BaseSpaceSheetProducerDeps {
  getSession: () => Pick<BaseSpaceSession, "apiBase" | "projectTokens"> | null;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Staged BaseSpace datasets (dataset, project, app session) read off the staged pairs' remote descriptors. */
export function stagedBaseSpaceDatasets(pairs: readonly MatchedFastqPair[]): StagedBaseSpaceDataset[] {
  const out = new Map<string, StagedBaseSpaceDataset>();
  for (const pair of pairs) {
    for (const f of [pair.r1, pair.r2]) {
      if (!isRemoteFastq(f) || f.kind !== "basespace" || !f.datasetId || !f.projectId) continue;
      if (!out.has(f.datasetId)) {
        out.set(f.datasetId, { datasetId: f.datasetId, projectId: f.projectId, appSessionId: f.appSessionId ?? null });
      }
    }
  }
  return [...out.values()];
}

/**
 * Turns a found sheet into a `basespace` layer labelled "From BaseSpace: <run or app session name> /
 * SampleSheet.csv (fetched automatically)", whose source descriptor names the run, app session and file.
 */
function foundToLayer(o: Extract<BaseSpaceSheetOutcome, { status: "found" }>): SampleSheetLayer {
  const { layer, sheet } = illuminaSampleSheetLayer(o.text, {
    // Stable per app session, so "Re-fetch" replaces the earlier proposal instead of stacking a copy.
    id: `basespace:${o.projectId}:${o.appSessionId}`,
    label: "",
    fetchedAt: o.fetchedAt,
    tiedToStaging: true,
  });
  const runName = o.runName ?? sheet.runName;
  const name = runName ?? o.appSessionName ?? `app session ${o.appSessionId}`;
  return {
    ...layer,
    label: `From BaseSpace: ${name} / ${o.sheet.fileName} (fetched automatically)`,
    externalIds: [...(o.runId ? [`run:${o.runId}`] : []), `appsession:${o.appSessionId}`, `file:${o.sheet.fileId}`],
    sourceRef: {
      projectId: o.projectId,
      appSessionId: o.appSessionId,
      ...(o.appSessionName ? { appSessionName: o.appSessionName } : {}),
      ...(o.runId ? { runId: o.runId } : {}),
      ...(runName ? { runName } : {}),
      fileId: o.sheet.fileId,
      fileName: o.sheet.fileName,
      viaScope: o.sheet.viaScope,
    },
  };
}

export type BaseSpaceSheetProducer = SampleSheetProducer &
  Required<Pick<SampleSheetProducer, "onStaged" | "addAction">> & {
    getStatus: () => BaseSpaceSheetStatus;
    /** Re-runs discovery for the current staging (Retry / "Re-fetch from BaseSpace"). */
    refetch: () => Promise<void>;
  };

/**
 * Builds the BaseSpace sample-sheet producer. After BaseSpace staging it looks for the producing
 * run's `SampleSheet.csv` in the background (project access only) and proposes one `basespace` layer
 * per sheet found. Its "Add from …" slot shows the discovery status with Retry / Re-fetch.
 */
export function createBaseSpaceSheetProducer(deps: BaseSpaceSheetProducerDeps): BaseSpaceSheetProducer {
  let status: BaseSpaceSheetStatus = { state: "idle" };
  let lastCtx: SampleSheetStagingContext | null = null;
  let generation = 0;
  const listeners = new Set<() => void>();
  const setStatus = (next: BaseSpaceSheetStatus) => {
    status = next;
    for (const l of listeners) l();
  };

  const run = async (ctx: SampleSheetStagingContext) => {
    const gen = ++generation;
    const current = () => gen === generation && !ctx.signal.aborted;
    const session = deps.getSession();
    const datasets = stagedBaseSpaceDatasets(ctx.pairs);
    if (ctx.matchSource !== "basespace" || datasets.length === 0) {
      setStatus({ state: "idle" });
      return;
    }
    if (!session) {
      setStatus({ state: "error", message: "BaseSpace is disconnected. Reconnect in New Run → BaseSpace, then re-fetch." });
      return;
    }
    setStatus({ state: "searching" });
    let outcomes: BaseSpaceSheetOutcome[];
    try {
      outcomes = await discoverBaseSpaceSampleSheets({
        session,
        datasets,
        signal: ctx.signal,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        ...(deps.now ? { now: deps.now } : {}),
      });
    } catch (err) {
      if (current()) {
        setStatus({ state: "error", message: err instanceof Error ? err.message : "BaseSpace sample-sheet lookup failed." });
      }
      return;
    }
    if (!current()) return;
    const groups: BaseSpaceSheetGroupStatus[] = outcomes.map((o) => {
      if (o.status !== "found") return o;
      const { status: _s, sheet: _f, text: _t, fetchedAt: _at, ...group } = o;
      try {
        const layer = foundToLayer(o);
        ctx.proposeLayer(layer);
        return { ...group, status: "found", label: layer.label, layerId: layer.id };
      } catch (err) {
        return {
          ...group,
          status: "error",
          message: `${o.sheet.fileName} from BaseSpace couldn't be read as an Illumina sample sheet: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    });
    setStatus({ state: "done", groups });
  };

  const producer = {
    kind: "basespace",
    label: "BaseSpace",
    order: 10,
    available: () => true,
    getStatus: () => status,
    async refetch() {
      if (lastCtx && !lastCtx.signal.aborted) await run(lastCtx);
    },
    onStaged(ctx: SampleSheetStagingContext) {
      lastCtx = ctx;
      ctx.signal.addEventListener("abort", () => {
        if (lastCtx === ctx) {
          lastCtx = null;
          generation++;
          setStatus({ state: "idle" });
        }
      });
      return run(ctx);
    },
    addAction: function BaseSpaceSheetStatusView() {
      const s = useSyncExternalStore(
        (cb) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        () => status
      );
      return <BaseSpaceSheetStatusPanel status={s} onRefetch={() => void producer.refetch()} />;
    },
  } satisfies BaseSpaceSheetProducer;
  return producer;
}

const groupName = (g: BaseSpaceSheetGroup) =>
  g.runName ?? g.appSessionName ?? (g.appSessionId ? `app session ${g.appSessionId}` : "uploaded datasets");

function groupMessage(g: BaseSpaceSheetGroupStatus): string {
  switch (g.status) {
    case "found":
      return "Found the run's sample sheet. Review the proposed layer below.";
    case "needs-run-consent":
      return `Run ${g.runId}${g.runName ? ` (${g.runName})` : ""} found, but its SampleSheet.csv isn't reachable with project access. Reading it needs read-only access to that run. You can carry on or upload a sheet.`;
    case "not-found":
    case "error":
      return g.message;
  }
}

function BaseSpaceSheetStatusPanel({ status, onRefetch }: { status: BaseSpaceSheetStatus; onRefetch: () => void }) {
  if (status.state === "idle") return null;
  const box = { flexBasis: "100%", order: 1, flexDirection: "column" as const, gap: 4 };
  if (status.state === "searching") {
    return (
      <div className="alert-banner info" style={box}>
        <span>
          <Loader2 size={13} className="spin" /> Looking for the run's SampleSheet.csv on BaseSpace…
        </span>
      </div>
    );
  }
  const anyFailed = status.state === "error" || status.groups.some((g) => g.status === "error");
  const anyFound = status.state === "done" && status.groups.some((g) => g.status === "found");
  return (
    <div className={`alert-banner ${anyFailed ? "err" : anyFound ? "info" : "warn"}`} style={box}>
      {status.state === "error" ? (
        <span>
          <AlertTriangle size={13} /> {status.message}
        </span>
      ) : (
        status.groups.map((g) => (
          <span key={`${g.projectId}:${g.appSessionId ?? "uploaded"}`}>
            {g.status === "found" ? <Cloud size={13} /> : <AlertTriangle size={13} />}{" "}
            {status.groups.length > 1 && <strong>{groupName(g)}: </strong>}
            {groupMessage(g)}
          </span>
        ))
      )}
      <span>
        <button type="button" className="btn sm" onClick={onRefetch}>
          <RefreshCw size={12} /> {anyFailed ? "Retry" : "Re-fetch from BaseSpace"}
        </button>
      </span>
    </div>
  );
}

export default createBaseSpaceSheetProducer({ getSession: loadBaseSpaceSession });
