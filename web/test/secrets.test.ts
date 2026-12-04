import { beforeAll, describe, expect, it } from "vitest";
import { assertInputSourceSecretFree } from "../src/lib/inputSources";
import { containsSecret, isShareableUrl } from "../src/lib/secrets";

const SECRETS = [
  "https://b.s3.amazonaws.com/k?X-Amz-Signature=abc",
  "X-Amz-Credential=AKIA/2026/us-east-1",
  "X-Goog-Signature=abc",
  "X-Goog-Credential=svc@proj",
  "Signature=abc",
  "access_token=abc",
  "refresh_token=abc",
  "token=abc",
  "Authorization: Basic abc",
  "Bearer abc",
];

describe("shared secret detector", () => {
  it("flags every credential and signed-URL fragment", () => {
    for (const s of SECRETS) expect(containsSecret(s), s).toBe(true);
    expect(containsSecret("Plate7_S1_R1.fastq.gz")).toBe(false);
  });

  it("backs the input-source provenance guard", () => {
    for (const s of SECRETS) {
      expect(
        () => assertInputSourceSecretFree({ sample: "S1", provider: "s3", mates: [], attributes: { h: s } }),
        s
      ).toThrow(/credential or signed URL/);
    }
  });

  it("keeps only links without secrets, query strings or local paths", () => {
    expect(isShareableUrl("https://drive.google.com/drive/folders/abc")).toBe(true);
    expect(isShareableUrl("https://x.example/f?sig=1")).toBe(false);
    expect(isShareableUrl("file:///Users/me/run")).toBe(false);
    expect(isShareableUrl("https://x.example/Bearer abc")).toBe(false);
  });
});

describe("worker credential boundary", () => {
  /** Raw source of every module under src/, keyed by path relative to src/. Read with `node:fs` so
   *  Vite doesn't have to transform the whole tree just to hand this test its text. */
  const sources: Record<string, string> = {};

  beforeAll(async () => {
    // The web package has no Node typings, so `node:fs` is typed here by hand.
    type Dirent = { name: string; isDirectory(): boolean };
    const fs = (await import("node:fs" as string)) as {
      readdirSync(p: URL, o: { withFileTypes: true }): Dirent[];
      readFileSync(p: URL, encoding: "utf8"): string;
    };
    const walk = (dir: URL, rel: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(new URL(`${entry.name}/`, dir), `${rel}${entry.name}/`);
        else if (/\.tsx?$/.test(entry.name)) sources[rel + entry.name] = fs.readFileSync(new URL(entry.name, dir), "utf8");
      }
    };
    walk(new URL("../src/", import.meta.url), "");
  });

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

  it("imports no BaseSpace or resolver code", () => {
    const graph = [...importGraph("engine/worker.ts")];
    expect(graph).toContain("lib/remote/fetchPipeline.ts");
    expect(graph).toContain("storage/opfs.ts");
    for (const f of graph) expect(f).not.toMatch(/basespace|resolver/i);
  });
});
