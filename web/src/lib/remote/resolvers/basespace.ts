/**
 * BaseSpace remote fetch resolver (main thread). Reads the per-project read token from the
 * BaseSpace session and asks the BaseSpace API for a fresh presigned S3 URL. The token never leaves
 * this module: the plan it returns carries only the presigned URL.
 */
import { isBaseSpaceApiBase, loadBaseSpaceSession, type BaseSpaceSession } from "../../basespace";
import type { BaseSpaceRemoteFastq } from "../../../types";
import { CredentialError, type FetchPlan } from "../fetchPlan";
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
      const res = await doFetch(
        `${d.apiBase.replace(/\/+$/, "")}/v2/files/${encodeURIComponent(d.fileId)}/content?redirect=meta`,
        { method: "GET", headers: { "x-access-token": token }, signal: ctx.signal }
      );
      if (res.status === 401) {
        throw new CredentialError("basespace", "expired", `BaseSpace session expired while resolving ${d.name}. Reconnect and re-run this sample.`);
      }
      if (res.status === 403) {
        throw new CredentialError("basespace", "rejected", `BaseSpace denied access to ${d.name}. Re-authorize the project and re-run this sample.`);
      }
      if (!res.ok) {
        throw new Error(`BaseSpace API error resolving ${d.name} (HTTP ${res.status}).`);
      }
      const meta = (await res.json()) as { HrefContent?: string };
      if (!meta.HrefContent) {
        throw new Error(`BaseSpace did not return a download URL for ${d.name}.`);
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

export default createBaseSpaceResolver({ getSession: loadBaseSpaceSession });
