/**
 * Google Drive remote fetch resolver (main thread). Turns a secret-free `gdrive` descriptor into an
 * `alt=media` fetch plan stamped with a Google session token. Downloads first read Drive's metadata
 * so the worker can verify size and `md5Checksum`. The token stays in the plan's headers only: never
 * in descriptors, input sources or provenance.
 */
import type { GDriveRemoteFastq } from "../../../types";
import { GoogleApiError, toCredentialError } from "../../google/errors";
import { driveMediaRequest, getDriveFile } from "../../google/rest/drive";
import type { GoogleRestDeps } from "../../google/rest/http";
import { googleSession, type GoogleSession } from "../../google/session";
import { RemoteFetchError } from "../fetchPipeline";
import type { FetchPlan } from "../fetchPlan";
import { registerReconnect, type ReconnectProvider } from "../reconnect";
import { defineResolver, type RemoteFetchResolver } from "../resolver";

/** Every dispatch gets a token good for at least this long (a 256 KiB probe or one FASTQ download). */
export const GDRIVE_MIN_TOKEN_VALIDITY_SECONDS = 600;

export interface GDriveResolverDeps {
  /** `invalidateAccessToken` drops a token Drive refused (401), so a reconnect replaces it. */
  session: Pick<GoogleSession, "getAccessToken"> & Partial<Pick<GoogleSession, "invalidateAccessToken">>;
  fetch?: typeof fetch;
  retry?: GoogleRestDeps["retry"];
}

const DRIVE_FOLDER_URL = "https://drive.google.com/drive/folders/";

/** Maps a metadata failure to the seam's errors: credentials pause or fail the sample, HTTP errors name the file. */
function toResolveError(err: unknown, d: GDriveRemoteFastq, url: string): unknown {
  if (!(err instanceof GoogleApiError)) return err;
  const named = new GoogleApiError({ kind: err.kind, status: err.status, message: `${d.name}: ${err.message}` });
  const credential = toCredentialError(named);
  if (credential !== named) return credential;
  return new RemoteFetchError({
    plan: { url, displayName: d.name },
    failure: err.status === null ? "network" : "http",
    status: err.status,
    detail: err.message,
    retryable: err.kind === "rate_limited" || err.kind === "server" || err.kind === "network",
  });
}

export function createGDriveResolver(deps: GDriveResolverDeps): RemoteFetchResolver<"gdrive"> {
  const getToken = () => deps.session.getAccessToken({ minValiditySeconds: GDRIVE_MIN_TOKEN_VALIDITY_SECONDS });
  const restDeps = (): GoogleRestDeps => ({
    fetch: deps.fetch ?? globalThis.fetch.bind(globalThis),
    getToken,
    ...(deps.retry ? { retry: deps.retry } : {}),
  });

  return defineResolver({
    kind: "gdrive",

    async refreshBeforeDispatch() {
      // One token covers every Drive file; this throws `needs-user-gesture` when a click is needed.
      await getToken();
    },

    toInputSource(d) {
      const attributes: Record<string, string> = {};
      if (d.parentId) attributes.parent_id = d.parentId;
      return { uri: `gdrive://files/${d.fileId}`, attributes };
    },

    presentInputSource(record) {
      const parentId = record.attributes.parent_id;
      return parentId ? [{ label: "Open folder in Google Drive", href: `${DRIVE_FOLDER_URL}${encodeURIComponent(parentId)}` }] : [];
    },

    async resolve(d, ctx): Promise<FetchPlan> {
      const ref = { fileId: d.fileId, ...(d.resourceKey ? { resourceKey: d.resourceKey } : {}) };
      const token = await getToken();
      const media = driveMediaRequest({ ...ref, token });
      const plan: FetchPlan = { url: media.url, headers: media.headers, displayName: d.name };

      let bytes = typeof d.size === "number" && d.size > 0 ? d.size : undefined;
      let md5 = d.expectedMd5?.toLowerCase();
      if (ctx.purpose === "download") {
        // Drive's metadata is the source of truth for verification; a probe only needs the first 256 KiB.
        try {
          const file = await getDriveFile(restDeps(), { ...ref, signal: ctx.signal });
          if (file.size !== undefined) bytes = Number(file.size);
          if (file.md5Checksum) md5 = file.md5Checksum.toLowerCase();
        } catch (err) {
          // A refused token is dropped, so Resume after Reconnect doesn't send it again.
          if (err instanceof GoogleApiError && err.kind === "unauthorized") deps.session.invalidateAccessToken?.(token);
          throw toResolveError(err, d, media.url);
        }
      }

      const expected: NonNullable<FetchPlan["expected"]> = {};
      if (bytes !== undefined) expected.bytes = bytes;
      if (md5) expected.md5 = md5;
      if (Object.keys(expected).length > 0) plan.expected = expected;
      return plan;
    },
  });
}

/** The paused-run "Reconnect Google" action: an interactive sign-in that refreshes the session token. */
export function createGDriveReconnect(session: Pick<GoogleSession, "connect" | "prepare">): ReconnectProvider {
  return {
    label: "Google",
    async reconnect() {
      await session.connect();
    },
    prepare: () => session.prepare(),
  };
}

// Registration only stores the object; nothing touches `window` until the user clicks Reconnect.
registerReconnect("gdrive", createGDriveReconnect(googleSession));

export default createGDriveResolver({ session: googleSession });
