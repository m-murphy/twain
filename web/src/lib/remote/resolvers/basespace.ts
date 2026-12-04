/**
 * BaseSpace remote fetch resolver (main thread). Reads the per-project read token from the
 * BaseSpace session and asks the BaseSpace API for a fresh presigned S3 URL. The token never leaves
 * this module: the plan it returns carries only the presigned URL.
 */
import {
  authorizeBaseSpace,
  BASESPACE_REGIONS,
  fetchCurrentUser,
  forgetBaseSpaceToken,
  isBaseSpaceApiBase,
  loadBaseSpaceSession,
  resolveCustomBaseSpaceDomain,
  saveBaseSpaceSession,
  type BaseSpaceOAuthResult,
  type BaseSpaceSession,
  type BaseSpaceTokenRejection,
  type BaseSpaceUser,
} from "../../basespace";
import type { BaseSpaceRemoteFastq } from "../../../types";
import { abortError, isAbortError } from "../../abort";
import { RemoteFetchError } from "../fetchPipeline";
import { CredentialError, type FetchPlan } from "../fetchPlan";
import { registerReconnect, type ReconnectProvider } from "../reconnect";
import { defineResolver, type RemoteFetchResolver } from "../resolver";

export interface BaseSpaceResolverDeps {
  getSession: () => BaseSpaceSession | null;
  /**
   * Forgets a token BaseSpace refused, so the paused run's Reconnect asks for a new one instead of
   * resuming with the same token. Defaults to the stored session's `forgetBaseSpaceToken`.
   */
  forgetToken?: (token: string, rejection: BaseSpaceTokenRejection) => void;
  fetch?: typeof fetch;
}

function tokenFor(session: BaseSpaceSession | null, d: BaseSpaceRemoteFastq): string {
  if (!session) {
    throw new CredentialError(
      "basespace",
      "needs-user-gesture",
      "BaseSpace is disconnected. Reconnect in New Run → BaseSpace, then resume."
    );
  }
  const token = d.projectId ? session.projectTokens[d.projectId] : session.browseToken;
  if (!token) {
    throw new CredentialError(
      "basespace",
      "needs-user-gesture",
      `BaseSpace project ${d.projectId} needs read access again. Authorize it in New Run → BaseSpace, then resume.`
    );
  }
  return token;
}

export function createBaseSpaceResolver(deps: BaseSpaceResolverDeps): RemoteFetchResolver<"basespace"> {
  return defineResolver({
    kind: "basespace",

    async refreshBeforeDispatch(descriptors) {
      const session = deps.getSession();
      for (const d of descriptors) tokenFor(session, d);
    },

    toInputSource(d) {
      const attributes: Record<string, string> = {};
      if (d.projectId) attributes.project_id = d.projectId;
      if (d.datasetId) attributes.dataset_id = d.datasetId;
      if (d.appSessionId) attributes.app_session_id = d.appSessionId;
      return { uri: `basespace://files/${d.fileId}`, attributes };
    },

    async resolve(d, ctx): Promise<FetchPlan> {
      const token = tokenFor(deps.getSession(), d);
      if (!isBaseSpaceApiBase(d.apiBase)) {
        throw new Error(`Refusing to send a BaseSpace token to a non-BaseSpace API host for ${d.name}.`);
      }
      const doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
      const metaUrl = `${d.apiBase.replace(/\/+$/, "")}/v2/files/${encodeURIComponent(d.fileId)}/content?redirect=meta`;
      // Errors name the API endpoint (query-free) and the file, never the token.
      const apiPlan = { url: metaUrl, displayName: d.name };
      let res: Response;
      try {
        res = await doFetch(metaUrl, { method: "GET", headers: { "x-access-token": token }, signal: ctx.signal });
      } catch (err) {
        if (ctx.signal?.aborted || isAbortError(err)) throw abortError();
        throw new RemoteFetchError({ plan: apiPlan, failure: "network", detail: "BaseSpace API network error", retryable: true });
      }
      // A refused token pauses the run (rather than failing every remaining sample with it): it is
      // forgotten first, so Reconnect asks BaseSpace for a new one and Resume doesn't reuse it.
      const forget = deps.forgetToken ?? forgetBaseSpaceToken;
      if (res.status === 401) {
        forget(token, { status: 401, ...(d.projectId ? { projectId: d.projectId } : {}) });
        throw new CredentialError(
          "basespace",
          "needs-user-gesture",
          `BaseSpace session expired while resolving ${d.name}. Reconnect BaseSpace, then resume.`
        );
      }
      if (res.status === 403) {
        if (!d.projectId) {
          throw new CredentialError("basespace", "rejected", `BaseSpace denied access to ${d.name}. Re-authorize the project and re-run this sample.`);
        }
        forget(token, { status: 403, projectId: d.projectId });
        throw new CredentialError(
          "basespace",
          "needs-user-gesture",
          `BaseSpace denied access to ${d.name}. Re-authorize project ${d.projectId} in BaseSpace, then resume.`
        );
      }
      if (!res.ok) {
        // 429 and 5xx are retried by the dispatch loop; 404 and the rest fail only this sample.
        throw new RemoteFetchError({
          plan: apiPlan,
          failure: "http",
          status: res.status,
          detail: `BaseSpace API HTTP ${res.status}`,
          retryable: res.status === 429 || res.status >= 500,
        });
      }
      const meta = (await res.json().catch(() => ({}))) as { HrefContent?: string };
      if (!meta.HrefContent) {
        throw new RemoteFetchError({
          plan: apiPlan,
          failure: "http",
          status: res.status,
          detail: "BaseSpace did not return a download URL",
          retryable: false,
        });
      }
      const expected: NonNullable<FetchPlan["expected"]> = {};
      if (typeof d.size === "number" && d.size > 0) expected.bytes = d.size;
      if (d.expectedMd5) expected.md5 = d.expectedMd5;
      const plan: FetchPlan = { url: meta.HrefContent, displayName: d.name };
      if (Object.keys(expected).length > 0) plan.expected = expected;
      return plan;
    },
  });
}

export interface BaseSpaceReconnectDeps {
  loadSession: () => BaseSpaceSession | null;
  saveSession: (session: BaseSpaceSession) => void;
  /** Opens the consent popup. It must be the first thing a click does, so each call is one click. */
  authorize: (params: { scope: string; webBase: string; apiBase: string }) => Promise<BaseSpaceOAuthResult>;
  fetchUser: (apiBase: string, token: string) => Promise<BaseSpaceUser>;
}

/** The region (or Enterprise domain) an API base belongs to. */
function regionFor(apiBase: string): { regionId: string; webBase: string; apiBase: string } {
  const known = BASESPACE_REGIONS.find((r) => r.apiBase === apiBase.replace(/\/+$/, ""));
  if (known) return { regionId: known.id, webBase: known.webBase, apiBase: known.apiBase };
  const custom = isBaseSpaceApiBase(apiBase) ? resolveCustomBaseSpaceDomain(apiBase) : null;
  if (!custom) throw new Error(`Can't reconnect to BaseSpace at ${apiBase}.`);
  return { regionId: "custom", ...custom };
}

/** BaseSpace's OAuth `scope` takes a comma-separated list, so one consent popup can grant all of them. */
const joinScopes = (scopes: readonly string[]) => scopes.join(",");

/** The most scopes one consent popup may ask for (the auth worker refuses more). */
export const MAX_SCOPES_PER_CONSENT = 25;

/** Thrown when one consent covered only some projects: another click approves the next batch. */
export class BaseSpaceMoreProjectsError extends Error {
  readonly remaining: number;
  constructor(approved: number, remaining: number, perPopup: number) {
    super(
      `BaseSpace approved ${approved} project${approved === 1 ? "" : "s"}; ` +
        `${remaining} more need${remaining === 1 ? "s" : ""} approval (one popup can ask for ${perPopup} at a time). ` +
        "Click Reconnect BaseSpace again to continue."
    );
    this.name = "BaseSpaceMoreProjectsError";
    this.remaining = remaining;
  }
}

/**
 * "Reconnect BaseSpace": one consent popup (a click can open only one) that grants everything the
 * descriptors need. With no session in their region it signs in (`browse global`) and approves
 * `read project <id>` for each of their projects together; with one, it approves the projects that
 * have no token yet. The single token is stored for each project it covers. No popup when the tab
 * already holds every token. A popup asks for at most `MAX_SCOPES_PER_CONSENT` scopes; when more
 * projects need approval, the tokens granted so far are saved and it rejects with
 * `BaseSpaceMoreProjectsError` so the next click approves the next batch.
 */
export function createBaseSpaceReconnect(deps: BaseSpaceReconnectDeps): ReconnectProvider {
  return {
    label: "BaseSpace",
    async reconnect(target) {
      const descriptors = (target?.descriptors ?? []).filter((d): d is BaseSpaceRemoteFastq => d.kind === "basespace");
      const projectIds = [...new Set(descriptors.flatMap((d) => (d.projectId ? [d.projectId] : [])))];
      const projectScopes = (ids: readonly string[]) => ids.map((id) => `read project ${id}`);
      const session = deps.loadSession();
      const apiBase = descriptors[0]?.apiBase ?? session?.apiBase ?? BASESPACE_REGIONS[0]!.apiBase;
      const signedIn = session !== null && session.apiBase.replace(/\/+$/, "") === apiBase.replace(/\/+$/, "");

      if (!signedIn) {
        const region = regionFor(apiBase);
        const batch = projectIds.slice(0, MAX_SCOPES_PER_CONSENT - 1); // one scope is `browse global`
        const auth = await deps.authorize({
          scope: joinScopes(["browse global", ...projectScopes(batch)]),
          webBase: region.webBase,
          apiBase: region.apiBase,
        });
        const user = await deps.fetchUser(auth.apiBase, auth.accessToken);
        deps.saveSession({
          regionId: region.regionId,
          webBase: region.webBase,
          apiBase: auth.apiBase,
          browseToken: auth.accessToken,
          user,
          projectTokens: Object.fromEntries(batch.map((id) => [id, auth.accessToken])),
          runTokens: {},
        });
        if (batch.length < projectIds.length) throw new BaseSpaceMoreProjectsError(batch.length, projectIds.length - batch.length, MAX_SCOPES_PER_CONSENT - 1);
        return;
      }

      const missing = projectIds.filter((id) => !session.projectTokens[id]);
      if (missing.length === 0) return;
      const batch = missing.slice(0, MAX_SCOPES_PER_CONSENT);
      const auth = await deps.authorize({ scope: joinScopes(projectScopes(batch)), webBase: session.webBase, apiBase: session.apiBase });
      const latest = deps.loadSession() ?? session;
      deps.saveSession({
        ...latest,
        projectTokens: { ...latest.projectTokens, ...Object.fromEntries(batch.map((id) => [id, auth.accessToken])) },
      });
      if (batch.length < missing.length) throw new BaseSpaceMoreProjectsError(batch.length, missing.length - batch.length, MAX_SCOPES_PER_CONSENT);
    },
  };
}

// Registration only stores the object; nothing touches `window` until the user clicks Reconnect.
registerReconnect(
  "basespace",
  createBaseSpaceReconnect({
    loadSession: loadBaseSpaceSession,
    saveSession: saveBaseSpaceSession,
    authorize: authorizeBaseSpace,
    fetchUser: fetchCurrentUser,
  })
);

export default createBaseSpaceResolver({ getSession: loadBaseSpaceSession });
