/**
 * BaseSpace remote fetch resolver (main thread). Reads the per-project read token from the
 * BaseSpace session and asks the BaseSpace API for a fresh presigned S3 URL. The token never leaves
 * this module: the plan it returns carries only the presigned URL.
 */
import {
  authorizeBaseSpace,
  BASESPACE_REGIONS,
  fetchCurrentUser,
  isBaseSpaceApiBase,
  loadBaseSpaceSession,
  resolveCustomBaseSpaceDomain,
  saveBaseSpaceSession,
  type BaseSpaceOAuthResult,
  type BaseSpaceSession,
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
      if (res.status === 401) {
        throw new CredentialError("basespace", "expired", `BaseSpace session expired while resolving ${d.name}. Reconnect and re-run this sample.`);
      }
      if (res.status === 403) {
        throw new CredentialError("basespace", "rejected", `BaseSpace denied access to ${d.name}. Re-authorize the project and re-run this sample.`);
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

/**
 * "Reconnect BaseSpace": signs in to the descriptors' region when the tab has no session there,
 * then approves `read project <id>` for each project they name that has no token. A browser lets a
 * click open one popup, so each call opens at most one; when more approvals remain it rejects with
 * what the next click does (progress so far is kept in the session).
 */
export function createBaseSpaceReconnect(deps: BaseSpaceReconnectDeps): ReconnectProvider {
  const nextStep = (descriptors: readonly BaseSpaceRemoteFastq[]) => {
    const session = deps.loadSession();
    const apiBase = descriptors[0]?.apiBase ?? session?.apiBase ?? BASESPACE_REGIONS[0]!.apiBase;
    if (!session || session.apiBase.replace(/\/+$/, "") !== apiBase.replace(/\/+$/, "")) {
      return { kind: "sign-in" as const, region: regionFor(apiBase) };
    }
    const projectId = [...new Set(descriptors.flatMap((d) => (d.projectId ? [d.projectId] : [])))].find((id) => !session.projectTokens[id]);
    return projectId ? { kind: "project" as const, session, projectId } : null;
  };

  return {
    label: "BaseSpace",
    async reconnect(target) {
      const descriptors = (target?.descriptors ?? []).filter((d): d is BaseSpaceRemoteFastq => d.kind === "basespace");
      const step = nextStep(descriptors);
      if (!step) return;
      if (step.kind === "sign-in") {
        const auth = await deps.authorize({ scope: "browse global", webBase: step.region.webBase, apiBase: step.region.apiBase });
        const user = await deps.fetchUser(auth.apiBase, auth.accessToken);
        deps.saveSession({
          regionId: step.region.regionId,
          webBase: step.region.webBase,
          apiBase: auth.apiBase,
          browseToken: auth.accessToken,
          user,
          projectTokens: {},
          runTokens: {},
        });
      } else {
        const scope = `read project ${step.projectId}`;
        const auth = await deps.authorize({ scope, webBase: step.session.webBase, apiBase: step.session.apiBase });
        const latest = deps.loadSession() ?? step.session;
        deps.saveSession({ ...latest, projectTokens: { ...latest.projectTokens, [step.projectId]: auth.accessToken } });
      }
      const after = nextStep(descriptors);
      if (after?.kind === "project") {
        const done = step.kind === "sign-in" ? "Signed in to BaseSpace." : `Approved BaseSpace project ${step.projectId}.`;
        throw new Error(`${done} Click Reconnect BaseSpace again to approve project ${after.projectId}.`);
      }
      if (after) throw new Error("BaseSpace sign-in didn't complete. Try again.");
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
