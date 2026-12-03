/**
 * S3-compatible bucket resolver (main thread). Keys stay in the credential session; for every
 * probe, demux and retry this resolver checks the object with a one-key list (which also proves the
 * keys still work) and presigns a fresh 15-minute GET, so a long queue never dispatches a stale
 * signature. Keys that are gone (reload, disconnect), expired or rejected mid-run mark the session
 * (so the Connect card asks too) and throw `CredentialError("needs-user-gesture")`: the run pauses
 * with every remaining sample intact until the user reconnects, instead of failing them one by one.
 * The object was listed with these keys at staging, so `AccessDenied` on the check means they were
 * revoked or narrowed since, and is treated as rejected keys too.
 */
import type { S3RemoteFastq } from "../../../types";
import { inspectPresignedUrl } from "../../cloud/presignedUrl";
import { READ_EXPIRES_SECONDS, S3Error } from "../../s3/client";
import { credentialFailureReason } from "../../s3/errors";
import { s3ConnectionProfiles, type ConnectionProfileStore, type S3ConnectionProfile } from "../../s3/connectionProfiles";
import { s3CredentialSession, type S3CredentialSession } from "../../s3/credentialSession";
import { requestTarget, resolveConnection } from "../../s3/providers";
import { CredentialError, type FetchPlan } from "../fetchPlan";
import { RemoteFetchError } from "../fetchPipeline";
import { registerReconnect, type ReconnectProvider } from "../reconnect";
import { defineResolver, type RemoteFetchResolver } from "../resolver";

export interface S3ResolverDeps {
  session: Pick<S3CredentialSession, "get" | "getClient" | "status" | "markNeedsReconnect">;
}

/**
 * The keys can't read `d` any more (`why` says how): the run pauses until the user reconnects. Every
 * case needs the user to enter keys, so all of them ask for a gesture.
 */
function credentialError(d: S3RemoteFastq, why: string): CredentialError {
  return new CredentialError(
    "s3",
    "needs-user-gesture",
    `${d.name}: ${why} for bucket ${d.bucket}. Reconnect S3 with fresh keys to continue the run.`
  );
}

/** Fails fast (no request) when the session is gone, expired or already marked for reconnect. */
function assertSessionUsable(session: S3ResolverDeps["session"], d: S3RemoteFastq): void {
  const status = session.status(d.connectionId);
  switch (status.state) {
    case "disconnected":
      throw credentialError(d, "this tab no longer holds S3 keys (the page was reloaded or disconnected)");
    case "expired":
      throw credentialError(d, "the S3 credentials have expired");
    case "needs-reconnect":
      throw status.reason === "expired"
        ? credentialError(d, "the S3 credentials have expired")
        : credentialError(d, "the storage provider rejected the S3 keys");
    default:
  }
}

/** The object's query-free HTTPS URL, for error display only. */
function objectUrl(session: S3ResolverDeps["session"], d: S3RemoteFastq): string {
  const info = session.get(d.connectionId);
  try {
    if (info) {
      const t = requestTarget(resolveConnection(info.connection), d.bucket, d.key);
      return `${t.origin}${t.path}`;
    }
  } catch {
    // Fall through to the endpoint host.
  }
  return `https://${d.endpointHost}/`;
}

export function createS3Resolver(deps: S3ResolverDeps): RemoteFetchResolver<"s3"> {
  const { session } = deps;

  function fetchError(d: S3RemoteFastq, err: S3Error): RemoteFetchError {
    const { status, message } = err.diagnosis;
    return new RemoteFetchError({
      plan: { url: objectUrl(session, d), displayName: d.name },
      failure: status === null ? "network" : "http",
      status,
      detail: message,
      retryable: err.retryable,
    });
  }

  return defineResolver({
    kind: "s3",

    async refreshBeforeDispatch(descriptors) {
      for (const d of descriptors) assertSessionUsable(session, d);
    },

    toInputSource(d) {
      const prefix = d.sourceAttributes?.prefix ?? d.key.slice(0, d.key.lastIndexOf("/") + 1);
      return { uri: `s3://${d.bucket}/${d.key}`, attributes: { endpoint_host: d.endpointHost, prefix } };
    },

    async resolve(d, ctx): Promise<FetchPlan> {
      assertSessionUsable(session, d);
      const client = session.getClient(d.connectionId);
      if (!client) throw credentialError(d, "this tab no longer holds S3 keys");

      let exists: boolean;
      try {
        exists = await client.objectExists(d.key, { signal: ctx.signal });
      } catch (err) {
        if (!(err instanceof S3Error)) throw err;
        const reason = credentialFailureReason(err);
        if (reason) {
          session.markNeedsReconnect(d.connectionId, reason);
          throw reason === "expired"
            ? credentialError(d, "the S3 credentials have expired")
            : credentialError(d, "the storage provider rejected the S3 keys");
        }
        if (err.diagnosis.code === "AccessDenied") {
          session.markNeedsReconnect(d.connectionId, "rejected");
          throw credentialError(d, "the S3 keys are no longer allowed to list this object (they may have been revoked since staging)");
        }
        throw fetchError(d, err);
      }
      if (!exists) {
        throw new RemoteFetchError({
          plan: { url: objectUrl(session, d), displayName: d.name },
          failure: "http",
          status: 404,
          detail: "The object no longer exists in the bucket.",
          retryable: false,
        });
      }

      let url: string;
      try {
        url = await client.presignGetObject(d.key, { expiresSeconds: READ_EXPIRES_SECONDS });
      } catch (err) {
        if (err instanceof S3Error) throw fetchError(d, err);
        throw err;
      }
      const plan: FetchPlan = { url, displayName: d.name };
      // What the URL encodes: signed on the client's skew-corrected clock, like the signature.
      const { expiry } = inspectPresignedUrl(url);
      if (expiry !== undefined) plan.expiry = expiry;
      if (typeof d.size === "number" && d.size > 0) plan.expected = { bytes: d.size };
      return plan;
    },
  });
}

export interface S3ReconnectDeps {
  session: Pick<S3CredentialSession, "status">;
  profiles: Pick<ConnectionProfileStore, "get" | "lastUsed">;
  /**
   * Opens the S3 credentials dialog, pre-filled from `profile` when given. Resolves with the
   * connection ID the user connected, or `null` when they dismissed it. Keys stay in the session.
   */
  openConnectDialog(opts: { profile?: S3ConnectionProfile; notice: string }): Promise<string | null>;
}

const usable = (session: S3ReconnectDeps["session"], connectionId: string) => {
  const { state } = session.status(connectionId);
  return state === "connected" || state === "expiring-soon";
};

/**
 * "Reconnect S3": for each connection the descriptors name that this tab holds no usable keys for,
 * opens the credentials dialog on that connection's saved profile and waits for the user to enter
 * keys. The dialog is in-page, so several connections can be asked for in one click. Rejects when
 * the user dismisses it or connects a different bucket.
 */
export function createS3Reconnect(deps: S3ReconnectDeps): ReconnectProvider {
  return {
    label: "S3",
    async reconnect(target) {
      const descriptors = (target?.descriptors ?? []).filter((d): d is S3RemoteFastq => d.kind === "s3");
      if (descriptors.length === 0) {
        const id = await deps.openConnectDialog({ profile: deps.profiles.lastUsed(), notice: "Enter keys for the bucket. They stay in this tab." });
        if (!id) throw new Error("S3 reconnect was cancelled.");
        return;
      }
      const byConnection = new Map<string, S3RemoteFastq>();
      for (const d of descriptors) if (!byConnection.has(d.connectionId)) byConnection.set(d.connectionId, d);
      for (const [connectionId, d] of byConnection) {
        if (usable(deps.session, connectionId)) continue;
        const profile = deps.profiles.get(connectionId);
        const id = await deps.openConnectDialog({
          ...(profile ? { profile } : {}),
          notice: `Enter keys that can read s3://${d.bucket}/ (${d.endpointHost}) to resume. They stay in this tab.`,
        });
        if (!id) throw new Error("S3 reconnect was cancelled.");
        if (id !== connectionId || !usable(deps.session, connectionId)) {
          throw new Error(`Connect to s3://${d.bucket}/ at ${d.endpointHost}, the bucket this run's FASTQs came from.`);
        }
      }
    },
  };
}

// Registration only stores the object; the dialog (React) loads when the user clicks Reconnect.
registerReconnect(
  "s3",
  createS3Reconnect({
    session: s3CredentialSession,
    profiles: s3ConnectionProfiles,
    openConnectDialog: (opts) => import("../../../sources/cloud/S3ReconnectDialog").then((m) => m.openS3ReconnectDialog(opts)),
  })
);

export default createS3Resolver({ session: s3CredentialSession });
