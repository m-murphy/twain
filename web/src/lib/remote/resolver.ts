/**
 * Remote fetch resolver plug-in contract. One module per provider kind lives in
 * `src/lib/remote/resolvers/<kind>.ts` and default-exports a `RemoteFetchResolver`. Resolvers run on
 * the main thread only: they hold the credential path and turn secret-free descriptors into
 * short-lived fetch plans for the worker.
 */
import type { RemoteFastqFile, RemoteFastqKind } from "../../types";
import type { FetchPlan } from "./fetchPlan";

export type ResolvePurpose = "probe" | "download";

export interface ResolveContext {
  purpose: ResolvePurpose;
  signal?: AbortSignal;
}

export type RemoteFastqOf<K extends RemoteFastqKind> = Extract<RemoteFastqFile, { kind: K }>;

export interface RemoteFetchResolver<K extends RemoteFastqKind = RemoteFastqKind> {
  kind: K;
  /** Builds a fetch plan. Throws `CredentialError` when credentials can't produce one. */
  resolve(descriptor: RemoteFastqOf<K>, ctx: ResolveContext): Promise<FetchPlan>;
  /**
   * Optional pre-dispatch credential refresh hook, called before every probe/demux dispatch with
   * the descriptors about to be fetched. Throw `CredentialError` with `needs-user-gesture` to pause
   * the run until the user re-authorises.
   */
  refreshBeforeDispatch?(descriptors: RemoteFastqOf<K>[], ctx: { signal?: AbortSignal }): Promise<void>;
}

/** Helper so plug-in modules get the descriptor type narrowed to their kind. */
export function defineResolver<K extends RemoteFastqKind>(resolver: RemoteFetchResolver<K>): RemoteFetchResolver<K> {
  return resolver;
}

/** Any registered resolver, whatever its kind. */
export type AnyRemoteFetchResolver = { [K in RemoteFastqKind]: RemoteFetchResolver<K> }[RemoteFastqKind];
