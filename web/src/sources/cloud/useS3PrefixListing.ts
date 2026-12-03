import { useEffect, useState } from "react";
import { isAbortError } from "../../lib/abort";
import type { FetchDiagnosis } from "../../lib/cloud/fetchDiagnosis";
import { diagnoseS3Failure } from "../../lib/s3/connectionCheck";
import { credentialFailureReason } from "../../lib/s3/errors";
import { s3CredentialSession } from "../../lib/s3/credentialSession";
import { listPrefix, type PrefixListing } from "../../lib/s3/prefixBrowser";

export interface S3PrefixListingState {
  /** The listing so far (grows page by page while `loading`). */
  listing: PrefixListing | null;
  loading: boolean;
  diagnosis: FetchDiagnosis | null;
}

/**
 * Lists one prefix level for a connected session, page by page. Changing `connectionId`, `prefix`
 * or `reloadKey` cancels the previous listing. Expired or rejected keys mark the session as needing
 * a reconnect.
 */
export function useS3PrefixListing(connectionId: string, prefix: string, reloadKey = 0): S3PrefixListingState {
  const [state, setState] = useState<S3PrefixListingState>({ listing: null, loading: true, diagnosis: null });

  useEffect(() => {
    const client = s3CredentialSession.getClient(connectionId);
    const info = s3CredentialSession.get(connectionId);
    if (!client || !info) return;
    const ctl = new AbortController();
    setState({ listing: null, loading: true, diagnosis: null });
    listPrefix(client, prefix, {
      signal: ctl.signal,
      onProgress: (listing) => {
        if (!ctl.signal.aborted) setState({ listing, loading: !listing.complete, diagnosis: null });
      },
    })
      .then((listing) => {
        if (!ctl.signal.aborted) setState({ listing, loading: false, diagnosis: null });
      })
      .catch(async (err: unknown) => {
        if (ctl.signal.aborted || isAbortError(err)) return;
        const reason = credentialFailureReason(err);
        if (reason) s3CredentialSession.markNeedsReconnect(connectionId, reason);
        const diagnosis = await diagnoseS3Failure(err, { connection: info.connection, fetch: globalThis.fetch.bind(globalThis), signal: ctl.signal }).catch(() => null);
        if (!ctl.signal.aborted) setState((s) => ({ listing: s.listing, loading: false, diagnosis }));
      });
    return () => ctl.abort();
  }, [connectionId, prefix, reloadKey]);

  return state;
}
