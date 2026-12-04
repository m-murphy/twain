import type { BaseSpaceRemoteFastq } from "../types";

export const DEFAULT_BASESPACE_AUTH_WORKER =
  "https://twain-basespace-auth.cloudflare-35b.workers.dev";

export function getAuthWorkerUrl(): string {
  const fromEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
    ?.VITE_BASESPACE_AUTH_URL;
  return (fromEnv || DEFAULT_BASESPACE_AUTH_WORKER).replace(/\/+$/, "");
}

export interface BaseSpaceRegion {
  id: string;
  label: string;
  webBase: string;
  apiBase: string;
}

export const BASESPACE_REGIONS: readonly BaseSpaceRegion[] = [
  {
    id: "us",
    label: "United States (basespace.illumina.com)",
    webBase: "https://basespace.illumina.com",
    apiBase: "https://api.basespace.illumina.com",
  },
  {
    id: "eu",
    label: "Europe — Frankfurt (euc1.sh.basespace.illumina.com)",
    webBase: "https://euc1.sh.basespace.illumina.com",
    apiBase: "https://api.euc1.sh.basespace.illumina.com",
  },
  {
    id: "au",
    label: "Australia — Sydney (aps2.sh.basespace.illumina.com)",
    webBase: "https://aps2.sh.basespace.illumina.com",
    apiBase: "https://api.aps2.sh.basespace.illumina.com",
  },
  {
    id: "ca",
    label: "Canada — Montreal (cac1.sh.basespace.illumina.com)",
    webBase: "https://cac1.sh.basespace.illumina.com",
    apiBase: "https://api.cac1.sh.basespace.illumina.com",
  },
];

const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*basespace\.illumina\.com$/i;

/** True when `apiBase` is an HTTPS BaseSpace API origin (`*.basespace.illumina.com`). */
export function isBaseSpaceApiBase(apiBase: string): boolean {
  try {
    const u = new URL(apiBase);
    return u.protocol === "https:" && HOST_RE.test(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Normalizes a custom / Enterprise BaseSpace host (e.g. `myorg.basespace.illumina.com`)
 * into `{ webBase, apiBase }`. Returns `null` if invalid.
 */
export function resolveCustomBaseSpaceDomain(input: string): { webBase: string; apiBase: string } | null {
  let cleaned = input.trim().toLowerCase();
  if (!cleaned) return null;
  if (!cleaned.startsWith("http://") && !cleaned.startsWith("https://")) {
    cleaned = `https://${cleaned}`;
  }
  try {
    const u = new URL(cleaned);
    if (!HOST_RE.test(u.hostname)) return null;
    const host = u.hostname.replace(/^api\./, "");
    return {
      webBase: `https://${host}`,
      apiBase: `https://api.${host}`,
    };
  } catch {
    return null;
  }
}

export interface BaseSpaceUser {
  id: string;
  name: string;
  email: string;
  isWorkgroup: boolean;
}

export interface BaseSpaceProject {
  id: string;
  name: string;
  totalSize: number;
  dateCreated: string;
  dateModified: string;
  ownerName: string;
}

export interface BaseSpaceDataset {
  id: string;
  name: string;
  totalSize: number;
  isArchived: boolean;
  dateCreated: string;
  dateModified: string;
  appSessionId: string | null;
  appSessionName: string | null;
}

export interface BaseSpaceSession {
  regionId: string;
  webBase: string;
  apiBase: string;
  browseToken: string;
  user: BaseSpaceUser;
  /** Per-project read tokens obtained via `read project <id>` consent. */
  projectTokens: Record<string, string>;
  /** Per-run read tokens obtained via `read run <id>` consent (to fetch a run's SampleSheet.csv). */
  runTokens: Record<string, string>;
}

const SESSION_KEY = "twain_basespace_session_v1";
const PENDING_NONCE_KEY = "twain_basespace_oauth_nonce_v1";

export function loadBaseSpaceSession(): BaseSpaceSession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<BaseSpaceSession>;
    if (!parsed.browseToken || !parsed.apiBase || !parsed.webBase || !parsed.user?.id) return null;
    return {
      regionId: parsed.regionId ?? "us",
      webBase: parsed.webBase,
      apiBase: parsed.apiBase,
      browseToken: parsed.browseToken,
      user: parsed.user,
      projectTokens: parsed.projectTokens && typeof parsed.projectTokens === "object" ? parsed.projectTokens : {},
      runTokens: parsed.runTokens && typeof parsed.runTokens === "object" ? parsed.runTokens : {},
    };
  } catch {
    return null;
  }
}

/**
 * Run tokens removed with `removeBaseSpaceRunToken`, keyed by run ID, stored next to the session.
 * A save that carries the same token for that run (a copy loaded before the removal) doesn't bring it back.
 */
const REMOVED_RUN_TOKENS_KEY = "removedRunTokens";

function readStoredSession(): { session: BaseSpaceSession; removedRunTokens: Record<string, string> } | null {
  const session = loadBaseSpaceSession();
  if (!session) return null;
  let removedRunTokens: Record<string, string> = {};
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "{}");
    const removed: unknown = raw && typeof raw === "object" ? Reflect.get(raw, REMOVED_RUN_TOKENS_KEY) : undefined;
    if (removed && typeof removed === "object") {
      removedRunTokens = Object.fromEntries(
        Object.entries(removed).filter((e): e is [string, string] => typeof e[1] === "string")
      );
    }
  } catch {
    // ignore
  }
  return { session, removedRunTokens };
}

function writeSession(session: BaseSpaceSession, removedRunTokens: Record<string, string>): void {
  sessionStorage.setItem(SESSION_KEY, JSON.stringify({ ...session, [REMOVED_RUN_TOKENS_KEY]: removedRunTokens }));
}

/**
 * Persists the session. Run tokens are granted outside the BaseSpace browser (sample-sheet consent),
 * so a save from a copy that predates a run grant keeps the stored run tokens of the same sign-in.
 * Tokens removed with `removeBaseSpaceRunToken` stay removed unless a new token is saved for that run.
 */
export function saveBaseSpaceSession(session: BaseSpaceSession): void {
  try {
    const stored = readStoredSession();
    if (!stored || stored.session.browseToken !== session.browseToken) {
      writeSession(session, {});
      return;
    }
    const removed = { ...stored.removedRunTokens };
    const runTokens: Record<string, string> = { ...stored.session.runTokens };
    for (const [runId, token] of Object.entries(session.runTokens)) {
      if (removed[runId] === token) continue;
      delete removed[runId];
      runTokens[runId] = token;
    }
    writeSession({ ...session, runTokens }, removed);
  } catch {
    // ignore private-mode quota issues
  }
}

/** Forgets the stored `read run <id>` token (e.g. after BaseSpace refused it), so it isn't sent again. */
export function removeBaseSpaceRunToken(runId: string): void {
  try {
    const stored = readStoredSession();
    const token = stored?.session.runTokens[runId];
    if (!stored || token === undefined) return;
    const { [runId]: _removed, ...runTokens } = stored.session.runTokens;
    writeSession({ ...stored.session, runTokens }, { ...stored.removedRunTokens, [runId]: token });
  } catch {
    // ignore
  }
}

/** BaseSpace refused a token: 401 (expired or revoked) or 403 (no access to `projectId`). */
export interface BaseSpaceTokenRejection {
  status: 401 | 403;
  projectId?: string;
}

/**
 * The session without a token BaseSpace just refused, so the next dispatch asks for a reconnect
 * instead of sending it again. A 401 drops every grant held under that token, and the whole sign-in
 * (`null`) when it is the browse token; a 403 drops only that project's grant. A token already
 * replaced (by a reconnect) is left alone.
 */
export function withoutRejectedBaseSpaceToken(
  session: BaseSpaceSession,
  token: string,
  rejection: BaseSpaceTokenRejection
): BaseSpaceSession | null {
  if (rejection.status === 401) {
    if (session.browseToken === token) return null;
    const keep = (tokens: Record<string, string>) => Object.fromEntries(Object.entries(tokens).filter(([, t]) => t !== token));
    return { ...session, projectTokens: keep(session.projectTokens), runTokens: keep(session.runTokens) };
  }
  const { projectId } = rejection;
  if (projectId === undefined || session.projectTokens[projectId] !== token) return session;
  const { [projectId]: _dropped, ...projectTokens } = session.projectTokens;
  return { ...session, projectTokens };
}

/** Forgets a token BaseSpace refused (see `withoutRejectedBaseSpaceToken`) in the stored session. */
export function forgetBaseSpaceToken(token: string, rejection: BaseSpaceTokenRejection): void {
  try {
    const stored = readStoredSession();
    if (!stored) return;
    const next = withoutRejectedBaseSpaceToken(stored.session, token, rejection);
    if (next === null) {
      clearBaseSpaceSession();
      return;
    }
    if (next === stored.session) return;
    // Dropped run grants stay dropped even if a stale copy of the session is saved later.
    const removed = { ...stored.removedRunTokens };
    for (const [runId, t] of Object.entries(stored.session.runTokens)) {
      if (next.runTokens[runId] === undefined) removed[runId] = t;
    }
    writeSession(next, removed);
  } catch {
    // ignore
  }
}

export function clearBaseSpaceSession(): void {
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // ignore
  }
}

/**
 * Applies an incremental per-resource grant (`read project <id>` or `read run <id>`) to the session,
 * returning the updated session, or null when the scope isn't a per-resource grant (e.g. the
 * `browse global` sign-in).
 */
export function applyBaseSpaceGrant(
  session: BaseSpaceSession,
  scope: string,
  accessToken: string
): BaseSpaceSession | null {
  const m = scope.trim().match(/^read (project|run) (\d+)$/i);
  if (!m) return null;
  const id = m[2]!;
  return m[1]!.toLowerCase() === "project"
    ? { ...session, projectTokens: { ...session.projectTokens, [id]: accessToken } }
    : { ...session, runTokens: { ...session.runTokens, [id]: accessToken } };
}

export interface BaseSpaceOAuthResult {
  accessToken: string;
  expiresIn: number | null;
  scope: string;
  apiBase: string;
}

interface WorkerOAuthMessage {
  type: "twain-basespace-oauth";
  ok: boolean;
  nonce: string;
  accessToken?: string;
  expiresIn?: number | null;
  scope?: string;
  apiBase?: string;
  error?: string;
}

function generateNonce(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/**
 * Checks whether the current URL hash contains a same-tab OAuth fallback payload
 * (`#bs_oauth=...`), validates its nonce, immediately strips it from the URL, and returns it.
 */
export function consumeRedirectOAuthHash():
  | { ok: true; result: BaseSpaceOAuthResult }
  | { ok: false; error: string }
  | null {
  if (typeof window === "undefined") return null;
  const hash = window.location.hash;
  if (!hash.startsWith("#bs_oauth=")) return null;
  const rawEncoded = hash.slice("#bs_oauth=".length);
  // Always strip sensitive fragment immediately
  window.history.replaceState(null, "", window.location.pathname + window.location.search);

  try {
    const expectedNonce = sessionStorage.getItem(PENDING_NONCE_KEY);
    sessionStorage.removeItem(PENDING_NONCE_KEY);
    const jsonStr = decodeURIComponent(escape(atob(decodeURIComponent(rawEncoded))));
    const msg = JSON.parse(jsonStr) as WorkerOAuthMessage;
    if (msg.type !== "twain-basespace-oauth") return null;
    if (!expectedNonce || msg.nonce !== expectedNonce) {
      return { ok: false, error: "OAuth session nonce mismatch. Please try signing in again." };
    }
    if (!msg.ok || !msg.accessToken) {
      return { ok: false, error: msg.error || "BaseSpace authorization failed." };
    }
    return {
      ok: true,
      result: {
        accessToken: msg.accessToken,
        expiresIn: msg.expiresIn ?? null,
        scope: msg.scope ?? "",
        apiBase: msg.apiBase ?? BASESPACE_REGIONS[0]!.apiBase,
      },
    };
  } catch {
    return { ok: false, error: "Failed to parse BaseSpace OAuth callback." };
  }
}

/**
 * Opens a BaseSpace OAuth 2.0 consent popup via the stateless Cloudflare Auth Worker
 * and resolves with the read-only access token once the user approves.
 */
export function authorizeBaseSpace(params: {
  scope: string;
  webBase: string;
  apiBase: string;
}): Promise<BaseSpaceOAuthResult> {
  const workerBase = getAuthWorkerUrl();
  const workerOrigin = new URL(workerBase).origin;
  const nonce = generateNonce();
  try {
    sessionStorage.setItem(PENDING_NONCE_KEY, nonce);
  } catch {
    // ignore
  }

  const startUrl = new URL(`${workerBase}/oauth/start`);
  startUrl.searchParams.set("origin", window.location.origin);
  startUrl.searchParams.set("scope", params.scope);
  startUrl.searchParams.set("nonce", nonce);
  startUrl.searchParams.set("webBase", params.webBase);
  startUrl.searchParams.set("apiBase", params.apiBase);

  const w = 540;
  const h = 680;
  const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - w) / 2));
  const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - h) / 2));
  const popup = window.open(
    startUrl.toString(),
    "twain_basespace_oauth",
    `width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`
  );

  if (!popup) {
    return Promise.reject(
      new Error("Popup was blocked by your browser. Please allow popups for this site and try again.")
    );
  }

  return new Promise<BaseSpaceOAuthResult>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      settled = true;
      window.removeEventListener("message", onMessage);
      window.clearInterval(pollClosed);
      window.clearTimeout(timeoutId);
      try {
        sessionStorage.removeItem(PENDING_NONCE_KEY);
      } catch {
        // ignore
      }
    };

    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== workerOrigin) return;
      const msg = ev.data as Partial<WorkerOAuthMessage> | null;
      if (!msg || msg.type !== "twain-basespace-oauth") return;
      if (msg.nonce !== nonce) return;
      cleanup();
      try {
        popup.close();
      } catch {
        // ignore
      }
      if (!msg.ok || !msg.accessToken) {
        reject(new Error(msg.error || "BaseSpace authorization was denied."));
        return;
      }
      resolve({
        accessToken: msg.accessToken,
        expiresIn: msg.expiresIn ?? null,
        scope: msg.scope ?? params.scope,
        apiBase: msg.apiBase ?? params.apiBase,
      });
    };

    window.addEventListener("message", onMessage);

    const pollClosed = window.setInterval(() => {
      if (settled) return;
      if (popup.closed) {
        cleanup();
        reject(new Error("BaseSpace sign-in window was closed before authorization completed."));
      }
    }, 400);

    const timeoutId = window.setTimeout(() => {
      if (settled) return;
      cleanup();
      try {
        popup.close();
      } catch {
        // ignore
      }
      reject(new Error("BaseSpace authorization timed out. Please try again."));
    }, 5 * 60 * 1000);
  });
}

/**
 * Asks for read-only access to one run (`read run <id>`) through the consent popup and stores the
 * token in the session's `runTokens`. Rejects when BaseSpace is disconnected or the popup is
 * declined, blocked or closed.
 */
export async function authorizeBaseSpaceRun(runId: string): Promise<void> {
  if (!/^\d+$/.test(runId)) throw new Error(`"${runId}" is not a BaseSpace run ID.`);
  const session = loadBaseSpaceSession();
  if (!session) throw new Error("BaseSpace is disconnected. Reconnect in New Run → BaseSpace first.");
  const auth = await authorizeBaseSpace({
    scope: `read run ${runId}`,
    webBase: session.webBase,
    apiBase: session.apiBase,
  });
  const updated = applyBaseSpaceGrant(loadBaseSpaceSession() ?? session, `read run ${runId}`, auth.accessToken);
  if (updated) saveBaseSpaceSession(updated);
}

/** User-facing text for a 401 from BaseSpace (expired or revoked sign-in). */
export const BASESPACE_UNAUTHORIZED_MESSAGE = "BaseSpace session expired or unauthorized. Please reconnect.";
/** User-facing text for a 403 from BaseSpace, or a missing per-project grant. */
export const BASESPACE_FORBIDDEN_MESSAGE = "BaseSpace denied access to this resource. Re-authorize project access.";

/** A non-2xx BaseSpace API response. `message` is the user-facing text (401/403 ask to reconnect / re-authorize). */
export class BaseSpaceApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "BaseSpaceApiError";
  }
}

export interface BaseSpaceApiGetOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

/** GET a BaseSpace v2 API path with an access token; throws `BaseSpaceApiError` on non-2xx. */
export async function bsApiGet<T>(
  apiBase: string,
  token: string,
  path: string,
  opts: BaseSpaceApiGetOptions = {}
): Promise<T> {
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const res = await doFetch(`${apiBase.replace(/\/+$/, "")}${path}`, {
    method: "GET",
    headers: {
      "x-access-token": token,
    },
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (!res.ok) {
    let detail = "";
    try {
      const errBody = (await res.json()) as {
        ResponseStatus?: { Message?: string };
        error_description?: string;
        error?: string;
      };
      detail =
        errBody.ResponseStatus?.Message || errBody.error_description || errBody.error || "";
    } catch {
      // ignore
    }
    if (res.status === 401) {
      throw new BaseSpaceApiError(401, detail || BASESPACE_UNAUTHORIZED_MESSAGE);
    }
    if (res.status === 403) {
      throw new BaseSpaceApiError(403, detail || BASESPACE_FORBIDDEN_MESSAGE);
    }
    throw new BaseSpaceApiError(res.status, detail || `BaseSpace API error (HTTP ${res.status}).`);
  }
  return (await res.json()) as T;
}

export async function fetchCurrentUser(apiBase: string, token: string): Promise<BaseSpaceUser> {
  const raw = await bsApiGet<{
    Id?: string;
    Name?: string;
    Email?: string;
    IsWorkgroup?: boolean;
  }>(apiBase, token, "/v2/users/current");
  return {
    id: String(raw.Id ?? ""),
    name: String(raw.Name ?? "BaseSpace User"),
    email: String(raw.Email ?? ""),
    isWorkgroup: Boolean(raw.IsWorkgroup),
  };
}

interface PagedResponse<T> {
  Items?: T[];
  Paging?: {
    DisplayedCount?: number;
    TotalCount?: number;
    Offset?: number;
    Limit?: number;
  };
}

export async function listProjects(
  apiBase: string,
  token: string,
  maxProjects = 500
): Promise<BaseSpaceProject[]> {
  const projects: BaseSpaceProject[] = [];
  const limit = 100;
  let offset = 0;

  while (projects.length < maxProjects) {
    const page = await bsApiGet<
      PagedResponse<{
        Id?: string;
        Name?: string;
        TotalSize?: number;
        DateCreated?: string;
        DateModified?: string;
        UserOwnedBy?: { Name?: string };
      }>
    >(apiBase, token, `/v2/projects?Limit=${limit}&Offset=${offset}&SortBy=DateModified&SortDir=Desc`);
    const items = page.Items ?? [];
    for (const p of items) {
      if (!p.Id) continue;
      projects.push({
        id: String(p.Id),
        name: String(p.Name ?? `Project ${p.Id}`),
        totalSize: Number(p.TotalSize ?? 0),
        dateCreated: String(p.DateCreated ?? ""),
        dateModified: String(p.DateModified ?? ""),
        ownerName: String(p.UserOwnedBy?.Name ?? ""),
      });
    }
    const displayed = page.Paging?.DisplayedCount ?? items.length;
    const total = page.Paging?.TotalCount;
    offset += displayed;
    if (displayed < limit || items.length === 0) break;
    if (typeof total === "number" && offset >= total) break;
  }

  return projects;
}

export async function listProjectFastqDatasets(
  apiBase: string,
  token: string,
  projectId: string,
  onProgress?: (loaded: number, total: number | null) => void,
  maxDatasets = 2000
): Promise<BaseSpaceDataset[]> {
  const datasets: BaseSpaceDataset[] = [];
  const limit = 100;
  let offset = 0;

  while (datasets.length < maxDatasets) {
    const page = await bsApiGet<
      PagedResponse<{
        Id?: string;
        Name?: string;
        TotalSize?: number;
        IsArchived?: boolean;
        DateCreated?: string;
        DateModified?: string;
        AppSession?: { Id?: string; Name?: string };
      }>
    >(
      apiBase,
      token,
      `/v2/projects/${encodeURIComponent(projectId)}/datasets?DatasetTypes=illumina.fastq.v1.8&Limit=${limit}&Offset=${offset}&SortBy=Name&SortDir=Asc`
    );
    const items = page.Items ?? [];
    for (const d of items) {
      if (!d.Id) continue;
      datasets.push({
        id: String(d.Id),
        name: String(d.Name ?? d.Id),
        totalSize: Number(d.TotalSize ?? 0),
        isArchived: Boolean(d.IsArchived),
        dateCreated: String(d.DateCreated ?? ""),
        dateModified: String(d.DateModified ?? ""),
        appSessionId: d.AppSession?.Id ? String(d.AppSession.Id) : null,
        appSessionName: d.AppSession?.Name ? String(d.AppSession.Name) : null,
      });
    }
    const displayed = page.Paging?.DisplayedCount ?? items.length;
    const total = typeof page.Paging?.TotalCount === "number" ? page.Paging.TotalCount : null;
    onProgress?.(datasets.length, total);
    offset += displayed;
    if (displayed < limit || items.length === 0) break;
    if (total !== null && offset >= total) break;
  }

  return datasets;
}

/**
 * Fetches `.fastq.gz` / `.fq.gz` / `.fastq` / `.fq` file metadata for the given datasets in parallel.
 */
export async function fetchDatasetFastqFiles(
  apiBase: string,
  token: string,
  datasetIds: readonly string[],
  onProgress?: (doneDatasets: number, totalDatasets: number) => void,
  concurrency = 8,
  context: { projectId?: string; appSessionIds?: Record<string, string | null> } = {}
): Promise<BaseSpaceRemoteFastq[]> {
  const { projectId, appSessionIds } = context;
  const files: BaseSpaceRemoteFastq[] = [];
  let cursor = 0;
  let done = 0;
  const total = datasetIds.length;
  const workers = Math.min(Math.max(1, concurrency), Math.max(1, total));

  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (cursor < total) {
        const dsId = datasetIds[cursor++]!;
        let offset = 0;
        while (true) {
          const page = await bsApiGet<
            PagedResponse<{
              Id?: string;
              Name?: string;
              Size?: number;
            }>
          >(apiBase, token, `/v2/datasets/${encodeURIComponent(dsId)}/files?Limit=100&Offset=${offset}`);
          const items = page.Items ?? [];
          for (const f of items) {
            if (!f.Id || !f.Name) continue;
            if (!/\.(fastq|fq)(\.gz)?$/i.test(f.Name)) continue;
            const file: BaseSpaceRemoteFastq = {
              kind: "basespace",
              fileId: String(f.Id),
              name: String(f.Name),
              size: Number(f.Size ?? 0),
              apiBase,
              datasetId: dsId,
            };
            if (projectId) file.projectId = projectId;
            const appSessionId = appSessionIds?.[dsId];
            if (appSessionId) file.appSessionId = appSessionId;
            files.push(file);
          }
          const displayed = page.Paging?.DisplayedCount ?? items.length;
          const pageTotal = page.Paging?.TotalCount;
          offset += displayed;
          if (displayed < 100 || items.length === 0) break;
          if (typeof pageTotal === "number" && offset >= pageTotal) break;
        }
        done += 1;
        onProgress?.(done, total);
      }
    })
  );

  return files;
}
