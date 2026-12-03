/**
 * BaseSpace `SampleSheet.csv` discovery (main thread). Given the BaseSpace session and the staged
 * FASTQ datasets, finds the sheet of the run that produced each app session's datasets and reads it
 * into memory. Sheet bytes go straight from BaseSpace (presigned URL) into the browser: never to the
 * auth worker, never to OPFS.
 *
 * The app-session property names and dataset layout are unverified against a live account (see the
 * spec's "API assumptions"), so lookups are deliberately forgiving.
 */
import { BaseSpaceApiError, bsApiGet, isBaseSpaceApiBase, type BaseSpaceSession } from "./basespace";
import { isAbortError } from "./abort";

/** A staged BaseSpace FASTQ dataset: where it lives and which app session wrote it (null when uploaded). */
export interface StagedBaseSpaceDataset {
  datasetId: string;
  projectId: string;
  appSessionId: string | null;
}

/** The parts of the BaseSpace session discovery reads. `runTokens` holds `read run <id>` grants, if any. */
export type BaseSpaceDiscoverySession = Pick<BaseSpaceSession, "apiBase" | "projectTokens"> &
  Partial<Pick<BaseSpaceSession, "runTokens">>;

export interface BaseSpaceSheetDiscoveryInput {
  session: BaseSpaceDiscoverySession;
  datasets: readonly StagedBaseSpaceDataset[];
  fetch?: typeof fetch;
  signal?: AbortSignal;
  now?: () => number;
}

/** The BaseSpace file chosen as the sheet, and which token scope could read it. */
export interface LocatedSampleSheetFile {
  fileId: string;
  fileName: string;
  viaScope: "project" | "run";
}

/** One group of staged datasets: same project and app session (uploaded datasets group with `appSessionId: null`). */
export interface BaseSpaceSheetGroup {
  projectId: string;
  appSessionId: string | null;
  appSessionName?: string;
  runId?: string;
  runName?: string;
  /** Staged datasets in this group (to scope the resulting layer to their samples). */
  datasetIds: string[];
}

export type BaseSpaceSheetNotFoundReason = "uploaded-datasets" | "no-sheet";

/** Discovery result for one group. */
export type BaseSpaceSheetOutcome =
  | (BaseSpaceSheetGroup & {
      status: "found";
      sheet: LocatedSampleSheetFile;
      /** Sheet text, read in memory. */
      text: string;
      fetchedAt: number;
    })
  | (BaseSpaceSheetGroup & {
      status: "needs-run-consent";
      appSessionId: string;
      runId: string;
      /** Set when a stored run token was refused (expired or revoked), so consent is asked again. */
      message?: string;
    })
  | (BaseSpaceSheetGroup & { status: "not-found"; reason: BaseSpaceSheetNotFoundReason; message: string })
  | (BaseSpaceSheetGroup & { status: "error"; message: string; httpStatus?: number });

const SHEET_NAME_RE = /^SampleSheet.*\.csv$/i;

interface Paged<T> {
  Items?: T[];
  Paging?: { DisplayedCount?: number; TotalCount?: number };
}

interface RawFile {
  Id?: string | number;
  Name?: string;
  Path?: string;
  DateCreated?: string;
}

interface RawDataset {
  Id?: string | number;
  AppSession?: { Id?: string | number };
  DatasetType?: { Id?: string };
}

interface RawProperty {
  Name?: string;
  Type?: string;
  Content?: unknown;
  Items?: unknown[];
  RunItems?: unknown[];
  FileItems?: unknown[];
}

interface RunRef {
  id: string;
  name?: string;
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : undefined;

type Api = <T>(path: string) => Promise<T>;

async function listAll<T>(api: Api, path: string, max = 5000): Promise<T[]> {
  const out: T[] = [];
  const sep = path.includes("?") ? "&" : "?";
  for (let offset = 0; out.length < max; ) {
    const page = await api<Paged<T>>(`${path}${sep}Limit=100&Offset=${offset}`);
    const items = page.Items ?? [];
    out.push(...items);
    const displayed = page.Paging?.DisplayedCount ?? items.length;
    offset += displayed;
    const total = page.Paging?.TotalCount;
    if (displayed < 100 || items.length === 0 || (typeof total === "number" && offset >= total)) break;
  }
  return out;
}

/** A run reference from a property value: `{ Id, ExperimentName|Name }` objects, or a bare ID when the property is run-typed. */
function runFromValue(value: unknown, runTyped: boolean): RunRef | null {
  if (value && typeof value === "object") {
    const v = value as Record<string, unknown>;
    const id = str(v.Id);
    if (!id) return null;
    const href = str(v.Href) ?? "";
    const looksLikeRun =
      runTyped || /\/runs\//i.test(href) || "ExperimentName" in v || "FlowcellBarcode" in v || "InstrumentType" in v;
    if (!looksLikeRun) return null;
    const name = str(v.ExperimentName) ?? str(v.Name);
    return name ? { id, name } : { id };
  }
  if (runTyped) {
    const id = str(value);
    if (id && /^\d+$/.test(id)) return { id };
  }
  return null;
}

const RUN_PROPERTY_NAMES = new Set(["input.runs", "input.run-id", "input.run", "input.run-ids", "input.runid"]);

/**
 * The app session's input run. Tries, in order: properties typed `run` / `run[]`, properties with a
 * known run-ish name (`Input.Runs`, `Input.run-id`, `Input.run`), then any property whose content
 * looks like a run (an `Id` plus `ExperimentName`, a `/runs/` href, or instrument fields).
 */
function findInputRun(props: readonly RawProperty[]): RunRef | null {
  const valuesOf = (p: RawProperty) => [p.Content, ...(p.Items ?? []), ...(p.RunItems ?? [])];
  const typed = props.filter((p) => /^run(\[\])?$/i.test(p.Type ?? ""));
  const named = props.filter((p) => RUN_PROPERTY_NAMES.has((p.Name ?? "").toLowerCase()));
  for (const p of [...typed, ...named]) {
    for (const v of valuesOf(p)) {
      const run = runFromValue(v, true);
      if (run) return run;
    }
  }
  for (const p of props) {
    for (const v of valuesOf(p)) {
      const run = runFromValue(v, false);
      if (run) return run;
    }
  }
  return null;
}

/** Sheet-named files referenced directly by `file` / `file[]` properties (e.g. a sheet input to BCL Convert). */
function sheetFilesFromProperties(props: readonly RawProperty[]): RawFile[] {
  const out: RawFile[] = [];
  for (const p of props) {
    if (!/^file(\[\])?$/i.test(p.Type ?? "")) continue;
    for (const v of [p.Content, ...(p.Items ?? []), ...(p.FileItems ?? [])]) {
      if (v && typeof v === "object") {
        const f = v as RawFile;
        if (str(f.Id) && f.Name && SHEET_NAME_RE.test(f.Name)) out.push(f);
      }
    }
  }
  return out;
}

/** Prefer an exact `SampleSheet.csv`, else the most recent `SampleSheet*.csv`. */
function pickSheet(files: readonly RawFile[]): RawFile | null {
  const sheets = files.filter((f) => str(f.Id) && f.Name && SHEET_NAME_RE.test(f.Name));
  if (sheets.length === 0) return null;
  const exact = sheets.find((f) => f.Name!.toLowerCase() === "samplesheet.csv");
  if (exact) return exact;
  return [...sheets].sort((a, b) => (b.DateCreated ?? "").localeCompare(a.DateCreated ?? ""))[0]!;
}

/** True for a file at the run root (`SampleSheet.csv`, not `Analysis/1/Data/SampleSheet.csv`). */
const isRunRootFile = (f: RawFile) => !(f.Path ?? f.Name ?? "").replace(/^\/+/, "").includes("/");

/**
 * The run's root `SampleSheet*.csv` (exact `SampleSheet.csv` first, else the newest), listed with a
 * `read run <id>` token. Null when the run root has none.
 */
async function findRunRootSheet(runApi: Api, runId: string): Promise<RawFile | null> {
  const files = await listAll<RawFile>(
    runApi,
    `/v2/runs/${encodeURIComponent(runId)}/files?extensions=.csv&directory=/&recursive=false`
  );
  return pickSheet(files.filter((f) => /\.csv$/i.test(f.Name ?? "") && isRunRootFile(f)));
}

const isFastqDataset = (d: RawDataset) => /fastq/i.test(d.DatasetType?.Id ?? "");

function groupDatasets(datasets: readonly StagedBaseSpaceDataset[]): BaseSpaceSheetGroup[] {
  const groups = new Map<string, BaseSpaceSheetGroup>();
  for (const d of datasets) {
    const key = `${d.projectId}\u0000${d.appSessionId ?? ""}`;
    let g = groups.get(key);
    if (!g) {
      g = { projectId: d.projectId, appSessionId: d.appSessionId, datasetIds: [] };
      groups.set(key, g);
    }
    if (!g.datasetIds.includes(d.datasetId)) g.datasetIds.push(d.datasetId);
  }
  return [...groups.values()];
}

/** Reads a BaseSpace file's content into memory via the presigned-content call (no token on the presigned fetch). */
async function downloadText(api: Api, fileId: string, doFetch: typeof fetch, signal?: AbortSignal): Promise<string> {
  const meta = await api<{ HrefContent?: string }>(`/v2/files/${encodeURIComponent(fileId)}/content?redirect=meta`);
  if (!meta.HrefContent) throw new Error("BaseSpace did not return a download URL for the sample sheet.");
  const res = await doFetch(meta.HrefContent, { method: "GET", ...(signal ? { signal } : {}) });
  if (!res.ok) throw new Error(`Downloading the sample sheet failed (HTTP ${res.status}).`);
  return res.text();
}

/**
 * Finds and reads the `SampleSheet.csv` for each group of staged datasets (grouped by project and
 * app session), using only the `read project` tokens already in the session. Returns one outcome per
 * group, in first-staged order:
 * - `found`: the sheet was in a non-FASTQ output dataset of the producing app session (or referenced
 *   by a `file` property) and has been read into memory.
 * - `needs-run-consent`: the app session names an input run but no sheet is reachable with project
 *   access; reading the run's files needs `read run <id>` consent.
 * - `not-found`: datasets were uploaded (no app session), or no sheet and no run were found.
 * - `error`: BaseSpace refused or failed; 401/403 carry the same reconnect / re-authorize text as
 *   FASTQ staging.
 * Aborts propagate as `AbortError`.
 */
export async function discoverBaseSpaceSampleSheets(input: BaseSpaceSheetDiscoveryInput): Promise<BaseSpaceSheetOutcome[]> {
  const { session, signal } = input;
  const doFetch = input.fetch ?? globalThis.fetch.bind(globalThis);
  const now = input.now ?? Date.now;
  const projectDatasets = new Map<string, Promise<RawDataset[]>>();
  const outcomes: BaseSpaceSheetOutcome[] = [];

  /** Step 3: the run's root sheet, with the run's own `read run <id>` token. */
  const fetchRunSheet = async (
    group: BaseSpaceSheetGroup & { appSessionId: string; runId: string },
    runToken: string
  ): Promise<BaseSpaceSheetOutcome> => {
    const runApi: Api = (path) => bsApiGet(session.apiBase, runToken, path, { fetch: doFetch, ...(signal ? { signal } : {}) });
    const runLabel = group.runName ? `${group.runName} (run ${group.runId})` : `Run ${group.runId}`;
    try {
      const file = await findRunRootSheet(runApi, group.runId);
      if (!file) {
        return {
          ...group,
          status: "not-found",
          reason: "no-sheet",
          message: `${runLabel} has no SampleSheet.csv at its root. Upload a sheet instead.`,
        };
      }
      const text = await downloadText(runApi, str(file.Id)!, doFetch, signal);
      return { ...group, status: "found", sheet: { fileId: str(file.Id)!, fileName: file.Name!, viaScope: "run" }, text, fetchedAt: now() };
    } catch (err) {
      if (err instanceof BaseSpaceApiError && (err.status === 401 || err.status === 403)) {
        return {
          ...group,
          status: "needs-run-consent",
          message: `BaseSpace refused the stored access to ${runLabel} (HTTP ${err.status}). Allow run access again, or upload a sheet.`,
        };
      }
      throw err;
    }
  };

  for (const group of groupDatasets(input.datasets)) {
    if (!group.appSessionId) {
      outcomes.push({
        ...group,
        status: "not-found",
        reason: "uploaded-datasets",
        message:
          "These FASTQ datasets were uploaded, not generated by a BaseSpace app session, so there is no run SampleSheet.csv to fetch. Upload a sheet instead.",
      });
      continue;
    }
    const appSessionId = group.appSessionId;
    const token = session.projectTokens[group.projectId];
    if (!token) {
      outcomes.push({
        ...group,
        status: "error",
        message: `BaseSpace project ${group.projectId} needs read access again. Authorize it in New Run → BaseSpace, then re-fetch.`,
      });
      continue;
    }
    if (!isBaseSpaceApiBase(session.apiBase)) {
      outcomes.push({ ...group, status: "error", message: "Refusing to send a BaseSpace token to a non-BaseSpace API host." });
      continue;
    }
    const api: Api = (path) => bsApiGet(session.apiBase, token, path, { fetch: doFetch, ...(signal ? { signal } : {}) });

    try {
      const appSession = await api<{ Name?: string; Properties?: { Items?: RawProperty[] } }>(
        `/v2/appsessions/${encodeURIComponent(appSessionId)}`
      );
      const appSessionName = str(appSession.Name);
      if (appSessionName) group.appSessionName = appSessionName;

      let props = appSession.Properties?.Items ?? [];
      if (props.length === 0) {
        props = await listAll<RawProperty>(api, `/v2/appsessions/${encodeURIComponent(appSessionId)}/properties`).catch(
          (err) => {
            if (err instanceof BaseSpaceApiError && err.status === 404) return [];
            throw err;
          }
        );
      }
      const run = findInputRun(props);
      if (run) {
        group.runId = run.id;
        if (run.name) group.runName = run.name;
      }

      let datasetsPromise = projectDatasets.get(group.projectId);
      if (!datasetsPromise) {
        datasetsPromise = listAll<RawDataset>(api, `/v2/projects/${encodeURIComponent(group.projectId)}/datasets`);
        projectDatasets.set(group.projectId, datasetsPromise);
      }
      const outputDatasets = (await datasetsPromise).filter(
        (d) => str(d.AppSession?.Id) === appSessionId && !isFastqDataset(d) && str(d.Id)
      );
      const candidates: RawFile[] = [...sheetFilesFromProperties(props)];
      for (const d of outputDatasets) {
        candidates.push(...(await listAll<RawFile>(api, `/v2/datasets/${encodeURIComponent(str(d.Id)!)}/files`)));
      }
      const file = pickSheet(candidates);
      const runToken = group.runId ? session.runTokens?.[group.runId] : undefined;

      if (file) {
        const text = await downloadText(api, str(file.Id)!, doFetch, signal);
        outcomes.push({
          ...group,
          status: "found",
          sheet: { fileId: str(file.Id)!, fileName: file.Name!, viaScope: "project" },
          text,
          fetchedAt: now(),
        });
      } else if (group.runId && runToken) {
        outcomes.push(await fetchRunSheet({ ...group, appSessionId, runId: group.runId }, runToken));
      } else if (group.runId) {
        outcomes.push({ ...group, appSessionId, runId: group.runId, status: "needs-run-consent" });
      } else {
        outcomes.push({
          ...group,
          status: "not-found",
          reason: "no-sheet",
          message: `No SampleSheet.csv was found in the outputs of ${group.appSessionName ?? `app session ${appSessionId}`}, and it doesn't name an input run.`,
        });
      }
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw err;
      outcomes.push({
        ...group,
        status: "error",
        message: err instanceof Error ? err.message : "BaseSpace sample-sheet lookup failed.",
        ...(err instanceof BaseSpaceApiError ? { httpStatus: err.status } : {}),
      });
    }
  }
  return outcomes;
}
