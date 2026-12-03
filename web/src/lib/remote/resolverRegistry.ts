/**
 * Discovers remote fetch resolver plug-ins from `./resolvers/*.ts` at build time. Adding a provider
 * means adding one file there; nothing else lists resolvers.
 */
import type { RemoteFastqFile, RemoteFastqKind } from "../../types";
import type { FetchPlan } from "./fetchPlan";
import type { AnyRemoteFetchResolver, RemoteFetchResolver, ResolveContext } from "./resolver";

export interface ResolverRegistry {
  kinds(): RemoteFastqKind[];
  has(kind: string): boolean;
  /** Throws "No resolver for `<kind>`" naming the missing plug-in file. */
  get(kind: string): AnyRemoteFetchResolver;
  resolve(descriptor: RemoteFastqFile, ctx: ResolveContext): Promise<FetchPlan>;
  /** Runs each involved resolver's `refreshBeforeDispatch` hook once with its descriptors. */
  refreshBeforeDispatch(descriptors: readonly RemoteFastqFile[], ctx: { signal?: AbortSignal }): Promise<void>;
}

export function buildResolverRegistry(resolvers: readonly AnyRemoteFetchResolver[]): ResolverRegistry {
  const byKind = new Map<string, AnyRemoteFetchResolver>();
  for (const r of resolvers) {
    if (byKind.has(r.kind)) throw new Error(`Duplicate remote fetch resolver for \`${r.kind}\``);
    byKind.set(r.kind, r);
  }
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
  Object.values(modules).flatMap((m) => (m.default ? [m.default] : []))
);
