/**
 * Discovers remote fetch resolver plug-ins from `./resolvers/*.ts` at build time. Adding a provider
 * means adding one file there; nothing else lists resolvers.
 */
import { assertUniquePluginIds, discoverPlugins } from "../discoverPlugins";
import type { InputSourceRecord, RemoteFastqFile, RemoteFastqKind } from "../../types";
import type { FetchPlan } from "./fetchPlan";
import type {
  AnyRemoteFetchResolver,
  InputSourceCitation,
  InputSourceFields,
  InputSourceLink,
  RemoteFetchResolver,
  ResolveContext,
} from "./resolver";

export interface ResolverRegistry {
  kinds(): RemoteFastqKind[];
  has(kind: string): boolean;
  /** Throws "No resolver for `<kind>`" naming the missing plug-in file. */
  get<K extends RemoteFastqKind>(kind: K): RemoteFetchResolver<K>;
  resolve(descriptor: RemoteFastqFile, ctx: ResolveContext): Promise<FetchPlan>;
  /** Runs each involved resolver's `refreshBeforeDispatch` hook once with its descriptors. */
  refreshBeforeDispatch(descriptors: readonly RemoteFastqFile[], ctx: { signal?: AbortSignal }): Promise<void>;
  /** The descriptor's resolver's secret-free provenance fields. */
  toInputSource(descriptor: RemoteFastqFile): InputSourceFields;
  /** Links from the record's provider plug-in, or `[]` when it has none (or the record is local). */
  presentInputSource(record: InputSourceRecord): InputSourceLink[];
  /** One citation per provider whose plug-in offers one, in first-seen provider order. */
  citeInputSources(records: readonly InputSourceRecord[]): Array<InputSourceCitation & { provider: RemoteFastqKind }>;
}

export function buildResolverRegistry(resolvers: readonly AnyRemoteFetchResolver[]): ResolverRegistry {
  assertUniquePluginIds(resolvers, (r) => r.kind, "remote fetch resolver");
  const byKind = new Map<string, AnyRemoteFetchResolver>(resolvers.map((r) => [r.kind, r]));
  const get = <K extends RemoteFastqKind>(kind: K): RemoteFetchResolver<K> => {
    const r = byKind.get(kind);
    if (!r) {
      throw new Error(
        `No resolver for \`${kind}\`. Add a remote fetch resolver plug-in at src/lib/remote/resolvers/${kind}.ts.`
      );
    }
    // Resolvers are keyed by their own `kind`, so the one stored under `kind` is a RemoteFetchResolver<K>.
    return r as RemoteFetchResolver<K>;
  };
  return {
    kinds: () => resolvers.map((r) => r.kind),
    has: (kind) => byKind.has(kind),
    get,
    resolve: (descriptor, ctx) => get(descriptor.kind).resolve(descriptor, ctx),
    toInputSource: (descriptor) => get(descriptor.kind).toInputSource(descriptor),
    presentInputSource: (record) => byKind.get(record.provider)?.presentInputSource?.(record) ?? [],
    citeInputSources(records) {
      const byProvider = new Map<RemoteFastqKind, InputSourceRecord[]>();
      for (const r of records) {
        if (r.provider === "local") continue;
        byProvider.set(r.provider, [...(byProvider.get(r.provider) ?? []), r]);
      }
      return [...byProvider].flatMap(([provider, list]) => {
        const citation = byKind.get(provider)?.citeInputSources?.(list);
        return citation ? [{ provider, ...citation }] : [];
      });
    },
    async refreshBeforeDispatch(descriptors, ctx) {
      const groups = new Map<RemoteFastqKind, RemoteFastqFile[]>();
      for (const d of descriptors) {
        const list = groups.get(d.kind) ?? [];
        list.push(d);
        groups.set(d.kind, list);
      }
      for (const [kind, list] of groups) {
        const r = get(kind);
        if (r.refreshBeforeDispatch) await r.refreshBeforeDispatch(list, ctx);
      }
    },
  };
}

const modules = import.meta.glob<{ default?: AnyRemoteFetchResolver }>("./resolvers/*.ts", { eager: true });

export const resolverRegistry: ResolverRegistry = buildResolverRegistry(
  discoverPlugins(modules, (r) => r.kind, "remote fetch resolver")
);
