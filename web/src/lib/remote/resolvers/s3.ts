/**
 * S3-compatible bucket resolver (main thread). Keys stay in the credential session; for every
 * probe, demux and retry this resolver checks the object with a one-key list (which also proves the
 * keys still work) and presigns a fresh 15-minute GET, so a long queue never dispatches a stale
 * signature. Expired or rejected keys fail only the sample, with a message that names it and asks
 * the user to reconnect, and mark the session so the Connect card asks too.
 */
import type { S3RemoteFastq } from "../../../types";
import { READ_EXPIRES_SECONDS, S3Error } from "../../s3/client";
import { s3CredentialSession, type NeedsReconnectReason, type S3CredentialSession } from "../../s3/credentialSession";
import { requestTarget, resolveConnection } from "../../s3/profiles";
import { CredentialError, type FetchPlan } from "../fetchPlan";
import { RemoteFetchError } from "../fetchPipeline";
import { defineResolver, type RemoteFetchResolver } from "../resolver";

export interface S3ResolverDeps {
  session: Pick<S3CredentialSession, "get" | "getClient" | "status" | "markNeedsReconnect">;
  now?: () => number;
}

/** S3 error codes meaning the keys themselves are bad (not just this object). */
const REJECTED_CODES = new Set(["InvalidAccessKeyId", "SignatureDoesNotMatch"]);

function credentialError(d: S3RemoteFastq, reason: NeedsReconnectReason, why: string): CredentialError {
  return new CredentialError(
    "s3",
    reason,
    `${d.name}: ${why} for bucket ${d.bucket}. Reconnect in New Run → Cloud storage → S3-compatible bucket with fresh keys and re-run this sample.`
  );
}

/** Fails fast (no request) when the session is gone, expired or already marked for reconnect. */
function assertSessionUsable(session: S3ResolverDeps["session"], d: S3RemoteFastq): void {
  const status = session.status(d.connectionId);
  switch (status.state) {
    case "disconnected":
      throw credentialError(d, "rejected", "this tab no longer holds S3 keys (the page was reloaded or disconnected)");
    case "expired":
      throw credentialError(d, "expired", "the S3 credentials have expired");
    case "needs-reconnect":
      throw status.reason === "expired"
        ? credentialError(d, "expired", "the S3 credentials have expired")
        : credentialError(d, "rejected", "the storage provider rejected the S3 keys");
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
  const now = deps.now ?? Date.now;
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
      if (!client) throw credentialError(d, "rejected", "this tab no longer holds S3 keys");

      let exists: boolean;
      try {
        exists = await client.objectExists(d.key, { signal: ctx.signal });
      } catch (err) {
        if (!(err instanceof S3Error)) throw err;
        const { kind, code } = err.diagnosis;
        if (kind === "expired") {
          session.markNeedsReconnect(d.connectionId, "expired");
          throw credentialError(d, "expired", "the S3 credentials have expired");
        }
        if (code && REJECTED_CODES.has(code)) {
          session.markNeedsReconnect(d.connectionId, "rejected");
          throw credentialError(d, "rejected", "the storage provider rejected the S3 keys");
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

      const signedAt = now();
      let url: string;
      try {
        url = await client.presignGetObject(d.key, { expiresSeconds: READ_EXPIRES_SECONDS });
      } catch (err) {
        if (err instanceof S3Error) throw fetchError(d, err);
        throw err;
      }
      const plan: FetchPlan = { url, displayName: d.name, expiry: signedAt + READ_EXPIRES_SECONDS * 1000 };
      if (typeof d.size === "number" && d.size > 0) plan.expected = { bytes: d.size };
      return plan;
    },
  });
}

export default createS3Resolver({ session: s3CredentialSession });
