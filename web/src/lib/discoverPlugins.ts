/**
 * The one contract for plug-in directories. Each registry calls `import.meta.glob(..., { eager: true })`
 * on its own directory (Vite needs a literal pattern there) and passes the modules here. Every
 * plug-in module default-exports its plug-in; modules without a default export (helpers, READMEs)
 * are skipped.
 */

/** Throws if two plug-ins share an id. */
export function assertUniquePluginIds<P>(plugins: readonly P[], idOf: (plugin: P) => string, label: string): void {
  const seen = new Set<string>();
  for (const p of plugins) {
    const id = idOf(p);
    if (seen.has(id)) throw new Error(`Duplicate ${label} \`${id}\``);
    seen.add(id);
  }
}

/** Each module's default export, in module order. Throws on duplicate ids. */
export function discoverPlugins<P>(
  modules: Readonly<Record<string, { default?: P }>>,
  idOf: (plugin: P) => string,
  label: string
): P[] {
  const plugins = Object.values(modules).flatMap((m) => (m.default === undefined ? [] : [m.default]));
  assertUniquePluginIds(plugins, idOf, label);
  return plugins;
}
