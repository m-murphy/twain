import { describe, expect, it } from "vitest";

/** Raw source of every module under src/, keyed by path relative to src/. */
const sources = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>("../src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true })
  ).map(([k, v]) => [k.replace(/^\.\.\/src\//, ""), v])
);

function resolveLocal(from: string, spec: string): string | null {
  const parts = from.split("/").slice(0, -1);
  for (const seg of spec.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== ".") parts.push(seg);
  }
  const base = parts.join("/");
  return [".ts", ".tsx", "/index.ts"].map((ext) => base + ext).find((f) => f in sources) ?? null;
}

/** Collects every local module reachable from `entry` through static imports. */
function importGraph(entry: string, seen = new Set<string>()): Set<string> {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  for (const m of sources[entry]!.matchAll(/(?:import|export)[^;]*?from\s+["'](\.[^"']+)["']/g)) {
    const file = resolveLocal(entry, m[1]!);
    if (file) importGraph(file, seen);
  }
  return seen;
}

describe("worker credential boundary", () => {
  it("imports no BaseSpace or resolver code", () => {
    const graph = [...importGraph("engine/worker.ts")];
    expect(graph).toContain("lib/remote/fetchPipeline.ts");
    expect(graph).toContain("storage/opfs.ts");
    for (const f of graph) expect(f).not.toMatch(/basespace|resolver/i);
  });
});
