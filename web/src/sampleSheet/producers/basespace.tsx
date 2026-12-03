import { useSyncExternalStore } from "react";
import { AlertTriangle, Cloud, KeyRound, Loader2, RefreshCw } from "lucide-react";
import { authorizeBaseSpaceRun, loadBaseSpaceSession, removeBaseSpaceRunToken } from "../../lib/basespace";
import {
  discoverBaseSpaceSampleSheets,
  type BaseSpaceDiscoverySession,
  type BaseSpaceSheetGroup,
  type BaseSpaceSheetOutcome,
  type StagedBaseSpaceDataset,
} from "../../lib/basespaceSampleSheet";
import { illuminaSampleSheetLayer, parseIlluminaSampleSheet } from "../../lib/illuminaSampleSheet";
import { mergeLayers, type SampleSheetLayer } from "../../lib/sampleSheetMerge";
import { isRemoteFastq, type MatchedFastqPair } from "../../types";
import type { SampleSheetProducer, SampleSheetStagingContext } from "../types";

/** What the panel shows for one group of staged datasets after discovery. */
export type BaseSpaceSheetGroupStatus =
  | (BaseSpaceSheetGroup & {
      status: "found";
      label: string;
      layerId: string;
      /** Sheet rows (excluding `Undetermined*`) that matched one of this run's staged samples, out of `rowsTotal`. */
      rowsMatched: number;
      rowsTotal: number;
      /** This run's staged samples (the layer's scope). */
      stagedSamples: number;
    })
  | Exclude<BaseSpaceSheetOutcome, { status: "found" }>;

export type BaseSpaceSheetStatus =
  | { state: "idle" }
  | { state: "searching" }
  | { state: "done"; groups: BaseSpaceSheetGroupStatus[] }
  | { state: "error"; message: string };

/** Where a `read run <id>` consent request stands (absent: not asked, or granted and re-fetched). */
export type RunConsentState = { state: "pending" } | { state: "declined"; message: string };

export interface BaseSpaceSheetProducerDeps {
  getSession: () => BaseSpaceDiscoverySession | null;
  /** Asks for `read run <id>` and stores the token in the session; rejects when declined. Defaults to the consent popup. */
  authorizeRun?: (runId: string) => Promise<void>;
  /** Forgets a stored run token BaseSpace refused. Defaults to removing it from the session. */
  forgetRunToken?: (runId: string) => void;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Staged BaseSpace datasets (dataset, project, app session) read off the staged pairs' remote descriptors. */
function stagedBaseSpaceDatasets(pairs: readonly MatchedFastqPair[]): StagedBaseSpaceDataset[] {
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

/** Staged sample IDs whose FASTQs come from any of `datasetIds`, in staging order (a BaseSpace layer's `scope`). */
function stagedSamplesForDatasets(pairs: readonly MatchedFastqPair[], datasetIds: readonly string[]): string[] {
  const wanted = new Set(datasetIds);
  const fromDataset = (f: MatchedFastqPair["r1"]) =>
    isRemoteFastq(f) && f.kind === "basespace" && !!f.datasetId && wanted.has(f.datasetId);
  return pairs.filter((p) => fromDataset(p.r1) || fromDataset(p.r2)).map((p) => p.sample);
}

const runKey = (g: BaseSpaceSheetGroup) =>
  g.runId ? `run:${g.runId}` : `appsession:${g.projectId}:${g.appSessionId ?? ""}`;

/**
 * Folds discovery outcomes into one per run, in first-seen order. App sessions that regenerated
 * FASTQs from the same run share that run's sheet, so a found sheet covers them all (no consent
 * prompt for that run), and an unreachable run is asked about once. Groups without a run stay per
 * app session. Each folded outcome's `datasetIds` is the union over the run.
 */
function groupOutcomesByRun(outcomes: readonly BaseSpaceSheetOutcome[]): BaseSpaceSheetOutcome[] {
  const byRun = new Map<string, BaseSpaceSheetOutcome[]>();
  for (const o of outcomes) {
    const key = runKey(o);
    byRun.set(key, [...(byRun.get(key) ?? []), o]);
  }
  return [...byRun.values()].map((members) => {
    const chosen =
      members.find((o) => o.status === "found") ??
      members.find((o) => o.status === "needs-run-consent") ??
      members[0]!;
    return { ...chosen, datasetIds: [...new Set(members.flatMap((o) => o.datasetIds))] };
  });
}

/**
 * Turns a found sheet into a `basespace` layer labelled "From BaseSpace: <run or app session name> /
 * SampleSheet.csv (fetched automatically)", whose source descriptor names the run, app session and file.
 */
function foundToLayer(o: Extract<BaseSpaceSheetOutcome, { status: "found" }>, scope: string[]): SampleSheetLayer {
  const sheet = parseIlluminaSampleSheet(o.text);
  const runName = o.runName ?? sheet.runName;
  const name = runName ?? o.appSessionName ?? `app session ${o.appSessionId}`;
  return illuminaSampleSheetLayer(sheet, {
    // Stable per run (else per app session), so "Re-fetch" replaces the earlier proposal instead of stacking a copy.
    id: o.runId ? `basespace:run:${o.runId}` : `basespace:${o.projectId}:${o.appSessionId}`,
    label: `From BaseSpace: ${name} / ${o.sheet.fileName} (fetched automatically)`,
    fetchedAt: o.fetchedAt,
    tiedToStaging: true,
    // Only this run's staged samples, so a matching sample ID in another run's sheet can't claim them.
    scope,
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
  }).layer;
}

export type BaseSpaceSheetProducer = SampleSheetProducer &
  Required<Pick<SampleSheetProducer, "onStaged" | "addAction">> & {
    getStatus: () => BaseSpaceSheetStatus;
    /** Re-runs discovery for the current staging (Retry / "Re-fetch from BaseSpace"). */
    refetch: () => Promise<void>;
    /** Asks for read-only access to one run, then re-fetches. Declining leaves staging as it is. */
    requestRunAccess: (runId: string) => Promise<void>;
    getRunConsent: () => Readonly<Record<string, RunConsentState>>;
  };

/**
 * Builds the BaseSpace sample-sheet producer. After BaseSpace staging it looks for the producing
 * run's `SampleSheet.csv` in the background (project access only) and proposes one `basespace` layer
 * per sheet found. Its "Add from …" slot shows the discovery status with Retry / Re-fetch.
 */
export function createBaseSpaceSheetProducer(deps: BaseSpaceSheetProducerDeps): BaseSpaceSheetProducer {
  let status: BaseSpaceSheetStatus = { state: "idle" };
  let runConsent: Readonly<Record<string, RunConsentState>> = {};
  let view: { status: BaseSpaceSheetStatus; runConsent: Readonly<Record<string, RunConsentState>> } = { status, runConsent };
  let lastCtx: SampleSheetStagingContext | null = null;
  let generation = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    view = { status, runConsent };
    for (const l of listeners) l();
  };
  const setStatus = (next: BaseSpaceSheetStatus) => {
    status = next;
    notify();
  };
  const setRunConsent = (runId: string, next: RunConsentState | null) => {
    const { [runId]: _prev, ...rest } = runConsent;
    runConsent = next ? { ...rest, [runId]: next } : rest;
    notify();
  };
  const authorizeRun = deps.authorizeRun ?? authorizeBaseSpaceRun;
  const forgetRunToken = deps.forgetRunToken ?? removeBaseSpaceRunToken;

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
    for (const o of outcomes) {
      // A stored run token that BaseSpace refused comes back as needs-run-consent with a message.
      if (o.status === "needs-run-consent" && o.message) forgetRunToken(o.runId);
    }
    const groups: BaseSpaceSheetGroupStatus[] = groupOutcomesByRun(outcomes).map((o) => {
      if (o.status !== "found") return o;
      const { status: _s, sheet: _f, text: _t, fetchedAt: _at, ...group } = o;
      try {
        const scope = stagedSamplesForDatasets(ctx.pairs, o.datasetIds);
        const layer = foundToLayer(o, scope);
        ctx.proposeLayer(layer);
        const { matched, total } = mergeLayers([layer], scope).matchCounts[layer.id]!;
        return {
          ...group,
          status: "found",
          label: layer.label,
          layerId: layer.id,
          rowsMatched: matched,
          rowsTotal: total,
          stagedSamples: scope.length,
        };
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
    getRunConsent: () => runConsent,
    async requestRunAccess(runId: string) {
      if (runConsent[runId]?.state === "pending") return;
      setRunConsent(runId, { state: "pending" });
      try {
        await authorizeRun(runId);
      } catch (err) {
        const why = err instanceof Error ? err.message : "Run access was not granted.";
        setRunConsent(runId, {
          state: "declined",
          message: `Run access wasn't granted: ${why} Staging carries on without this run's sheet; you can upload one with Upload TSV / CSV.`,
        });
        return;
      }
      setRunConsent(runId, null);
      await producer.refetch();
    },
    onStaged(ctx: SampleSheetStagingContext) {
      lastCtx = ctx;
      runConsent = {};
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
      const v = useSyncExternalStore(
        (cb) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        () => view
      );
      return (
        <BaseSpaceSheetStatusPanel
          status={v.status}
          runConsent={v.runConsent}
          onRefetch={() => void producer.refetch()}
          onRequestRunAccess={(runId) => void producer.requestRunAccess(runId)}
        />
      );
    },
  } satisfies BaseSpaceSheetProducer;
  return producer;
}

const groupName = (g: BaseSpaceSheetGroup) =>
  g.runName ?? g.appSessionName ?? (g.appSessionId ? `app session ${g.appSessionId}` : "uploaded datasets");

function groupMessage(g: BaseSpaceSheetGroupStatus): string {
  switch (g.status) {
    case "found":
      return `Found the run's sample sheet: ${g.rowsMatched} of ${g.rowsTotal} sheet row${g.rowsTotal === 1 ? "" : "s"} match this run's ${g.stagedSamples} staged sample${g.stagedSamples === 1 ? "" : "s"}. Review the proposed layer below.`;
    case "needs-run-consent":
      return (
        g.message ??
        `Run ${g.runId}${g.runName ? ` (${g.runName})` : ""} found, but its SampleSheet.csv isn't reachable with project access. Reading it needs read-only access to that run. You can carry on or upload a sheet.`
      );
    case "not-found":
    case "error":
      return g.message;
  }
}

/** The consent button for a run whose sheet needs `read run <id>`, or what happened when it was asked for. */
function RunConsentAction({
  runId,
  consent,
  onRequest,
}: {
  runId: string;
  consent: RunConsentState | undefined;
  onRequest: (runId: string) => void;
}) {
  const pending = consent?.state === "pending";
  return (
    <span style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 4 }}>
      <button type="button" className="btn sm" disabled={pending} onClick={() => onRequest(runId)}>
        {pending ? <Loader2 size={12} className="spin" /> : <KeyRound size={12} />} Allow twain to read run {runId} to
        fetch its SampleSheet.csv
      </button>
      {consent?.state === "declined" && <span>{consent.message}</span>}
    </span>
  );
}

function BaseSpaceSheetStatusPanel({
  status,
  runConsent,
  onRefetch,
  onRequestRunAccess,
}: {
  status: BaseSpaceSheetStatus;
  runConsent: Readonly<Record<string, RunConsentState>>;
  onRefetch: () => void;
  onRequestRunAccess: (runId: string) => void;
}) {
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
          <span key={runKey(g)}>
            {g.status === "found" ? <Cloud size={13} /> : <AlertTriangle size={13} />}{" "}
            {status.groups.length > 1 && <strong>{groupName(g)}: </strong>}
            {groupMessage(g)}
            {g.status === "needs-run-consent" && (
              <RunConsentAction runId={g.runId} consent={runConsent[g.runId]} onRequest={onRequestRunAccess} />
            )}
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
