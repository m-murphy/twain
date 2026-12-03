/**
 * Presigned-link remote fetch resolver (main thread). The signed URL lives only in the presigned
 * link store; this resolver looks it up and hands it to the worker as the fetch plan. Descriptors
 * and input-source records carry the URL without its query string.
 */
import { inspectPresignedUrl } from "../../cloud/presignedUrl";
import type { PresignedRemoteFastq } from "../../../types";
import { CredentialError, type FetchPlan } from "../fetchPlan";
import { presignedLinkStore, redactUrlForDisplay, type PresignedLinkStore } from "../presignedLinkStore";
import { defineResolver, type RemoteFetchResolver } from "../resolver";

export interface PresignedResolverDeps {
  store: PresignedLinkStore;
  now?: () => number;
}

function signedUrlFor(store: PresignedLinkStore, d: PresignedRemoteFastq): string {
  const url = store.get(d.linkId);
  if (!url) {
    throw new CredentialError(
      "presigned",
      "rejected",
      `The presigned link for ${d.name} is no longer in memory (the page was reloaded). Paste the links again in New Run → Cloud storage and re-run this sample.`
    );
  }
  return url;
}

export function createPresignedResolver(deps: PresignedResolverDeps): RemoteFetchResolver<"presigned"> {
  const now = deps.now ?? Date.now;
  return defineResolver({
    kind: "presigned",

    async refreshBeforeDispatch(descriptors) {
      for (const d of descriptors) signedUrlFor(deps.store, d);
    },

    toInputSource(d) {
      const attributes: Record<string, string> = {};
      const host = d.sourceAttributes?.host;
      if (host) attributes.host = host;
      return { uri: redactUrlForDisplay(d.displayUrl), attributes };
    },

    async resolve(d): Promise<FetchPlan> {
      const url = signedUrlFor(deps.store, d);
      const { expiry } = inspectPresignedUrl(url);
      if (expiry !== undefined && expiry <= now()) {
        // Pauses the run (the remaining samples keep their place): the user pauses it and pastes
        // fresh links on its resume card. A probe, which can't pause, just skips the file.
        throw new CredentialError(
          "presigned",
          "needs-user-gesture",
          `The presigned link for ${d.name} has expired. Pause the run, get fresh links from your provider and paste them on the run's card to continue.`
        );
      }
      const plan: FetchPlan = { url, displayName: d.name };
      if (typeof d.size === "number" && d.size > 0) plan.expected = { bytes: d.size };
      if (expiry !== undefined) plan.expiry = expiry;
      return plan;
    },
  });
}

export default createPresignedResolver({ store: presignedLinkStore });
