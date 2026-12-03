/**
 * Discovers remote fetch resolver plug-ins from `./resolvers/*.ts` at build time. Adding a provider
 * means adding one file there; nothing else lists resolvers.
 */
import { assertUniquePluginIds, discoverPlugins } from "../discoverPlugins";
import type { InputSourceRecord, RemoteFastqFile, RemoteFastqKind } from "../../types";
import type { FetchPlan } from "./fetchPlan";
import type {
  AnyRemoteFetchResolver,
  InputSourceFields,
  InputSourceLink,
  RemoteFetchResolver,
  ResolveContext,
} from "./resolver";

export interface ResolverRegistry {
  kinds(): RemoteFastqKind[];
  has(kind: string): boolean;
  /** Throws "No resolver for `<kind>`" naming the missing plug-in file. */
  get(kind: string): AnyRemoteFetchResolver;
  resolve(descriptor: RemoteFastqFile, ctx: ResolveContext): Promise<FetchPlan>;
  /** Runs each involved resolver's `refreshBeforeDispatch` hook once with its descriptors. */
  refreshBeforeDispatch(descriptors: readonly RemoteFastqFile[], ctx: { signal?: AbortSignal }): Promise<void>;
  /** The descriptor's resolver's secret-free provenance fields. */
  toInputSource(descriptor: RemoteFastqFile): InputSourceFields;
  /** Links from the record's provider plug-in, or `[]` when it has none (or the record is local). */
  presentInputSource(record: InputSourceRecord): InputSourceLink[];
}

export function buildResolverRegistry(resolvers: readonly AnyRemoteFetchResolver[]): ResolverRegistry {
  assertUniquePluginIds(resolvers, (r) => r.kind, "remote fetch resolver");
  const byKind = new Map<string, AnyRemoteFetchResolver>(resolvers.map((r) => [r.kind, r]));
  const get = (kind: string): AnyRemoteFetchResolver => {
    const r = byKind.get(kind);
    if (!r) {
      throw new Error(
        `No resolver for \`${kind}\`. Add a remote fetch resolver plug-in at src/lib/remote/resolvers/${kind}.ts.`
      );
    }
    return r;
  };
  return {
    kinds: () => [...byKind.keys()] as RemoteFastqKind[],
    has: (kind) => byKind.has(kind),
    get,
    // The registry keys resolvers by `kind`, so the resolver always matches the descriptor's kind.
    resolve: (descriptor, ctx) => (get(descriptor.kind) as RemoteFetchResolver).resolve(descriptor as never, ctx),
    toInputSource: (descriptor) => (get(descriptor.kind) as RemoteFetchResolver).toInputSource(descriptor as never),
    presentInputSource: (record) => byKind.get(record.provider)?.presentInputSource?.(record) ?? [],
    async refreshBeforeDispatch(descriptors, ctx) {
      const groups = new Map<string, RemoteFastqFile[]>();
      for (const d of descriptors) {
        const list = groups.get(d.kind) ?? [];
        list.push(d);
        groups.set(d.kind, list);
      }
      for (const [kind, list] of groups) {
        const r = get(kind) as RemoteFetchResolver;
        if (r.refreshBeforeDispatch) await r.refreshBeforeDispatch(list as never, ctx);
      }
    },
  };
}

const modules = import.meta.glob<{ default?: AnyRemoteFetchResolver }>("./resolvers/*.ts", { eager: true });

export const resolverRegistry: ResolverRegistry = buildResolverRegistry(
  discoverPlugins(modules, (r) => r.kind, "remote fetch resolver")
);
