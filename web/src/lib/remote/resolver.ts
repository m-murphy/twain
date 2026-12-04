/**
 * Remote fetch resolver plug-in contract. One module per provider kind lives in
 * `src/lib/remote/resolvers/<kind>.ts` and default-exports a `RemoteFetchResolver`. Resolvers run on
 * the main thread only: they hold the credential path and turn secret-free descriptors into
 * short-lived fetch plans for the worker.
 */
import type { InputSourceRecord, RemoteFastqFile, RemoteFastqKind } from "../../types";
import type { FetchPlan } from "./fetchPlan";

export type ResolvePurpose = "probe" | "download";

export interface ResolveContext {
  purpose: ResolvePurpose;
  signal?: AbortSignal;
}

/** What a resolver contributes to a mate's input-source record. Must be secret-free. */
export interface InputSourceFields {
  /** Stable identifier such as `basespace://files/<id>`, never a presigned or token-bearing URL. */
  uri?: string;
  attributes: Record<string, string>;
}

/** A provider-specific link shown next to an input source in Run Detail. */
export interface InputSourceLink {
  label: string;
  href: string;
}

/** Plain text a run's records can be cited with (e.g. an accession list), and its copy-action label. */
export interface InputSourceCitation {
  label: string;
  text: string;
}

export type RemoteFastqOf<K extends RemoteFastqKind> = Extract<RemoteFastqFile, { kind: K }>;

export interface RemoteFetchResolver<K extends RemoteFastqKind = RemoteFastqKind> {
  kind: K;
  /** Builds a fetch plan. Throws `CredentialError` when credentials can't produce one. */
  resolve(descriptor: RemoteFastqOf<K>, ctx: ResolveContext): Promise<FetchPlan>;
  /**
   * Optional pre-dispatch credential refresh hook, called with the descriptors about to be fetched
   * before every dispatch (`probe` or `download`) and before every mid-run re-plan. Throw `CredentialError` with `needs-user-gesture` to pause
   * the run until the user re-authorises.
   */
  refreshBeforeDispatch?(descriptors: RemoteFastqOf<K>[], ctx: { signal?: AbortSignal }): Promise<void>;
  /** Secret-free provenance for one descriptor (`uri` plus attributes). */
  toInputSource(descriptor: RemoteFastqOf<K>): InputSourceFields;
  /** Optional links (e.g. a provider's browser page) for a recorded input source. */
  presentInputSource?(record: InputSourceRecord): InputSourceLink[];
  /** Optional citation for all of a run's records from this provider; null when there's nothing to cite. */
  citeInputSources?(records: readonly InputSourceRecord[]): InputSourceCitation | null;
}

/** Helper so plug-in modules get the descriptor type narrowed to their kind. */
export function defineResolver<K extends RemoteFastqKind>(resolver: RemoteFetchResolver<K>): RemoteFetchResolver<K> {
  return resolver;
}

/** Any registered resolver, whatever its kind. */
export type AnyRemoteFetchResolver = { [K in RemoteFastqKind]: RemoteFetchResolver<K> }[RemoteFastqKind];
