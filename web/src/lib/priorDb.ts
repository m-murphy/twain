export interface ParsedPriorMeta {
  rowCount: number;
  runs: string[];
  headerLines: string[];
  contentHash: string;
}

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  // Deterministic FNV-1a 64-bit fallback for non-secure test contexts
  let h = 0xcbf29ce484222325n;
  for (const b of bytes) {
    h ^= BigInt(b);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}

/**
 * Parses a compiled `twain` allele database snapshot (`db.tsv`), extracting `#` provenance
 * comments, included run names (for self-leakage warnings), row count, and content hash.
 */
export async function inspectPriorDb(text: string): Promise<ParsedPriorMeta> {
  const headerLines: string[] = [];
  const runs: string[] = [];
  let rowCount = 0;
  let sawTableHeader = false;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      headerLines.push(line);
      const runsMatch = line.match(/^#\s*runs?\s*:\s*(.+)$/i);
      if (runsMatch) {
        for (const r of runsMatch[1]!.split(/[,\s]+/)) {
          const clean = r.trim();
          if (clean) runs.push(clean);
        }
      }
      continue;
    }
    if (!sawTableHeader) {
      sawTableHeader = true;
      continue;
    }
    rowCount += 1;
  }

  const contentHash = await sha256Hex(text);
  return { rowCount, runs, headerLines, contentHash };
}
