/** Discovers FASTQ source tab plug-ins from `./tabs/*.tsx` at build time. */
import type { FastqSourceTab } from "./sourceTab";

export function buildSourceTabList(tabs: readonly FastqSourceTab[]): FastqSourceTab[] {
  const seen = new Set<string>();
  for (const t of tabs) {
    if (seen.has(t.id)) throw new Error(`Duplicate FASTQ source tab \`${t.id}\``);
    seen.add(t.id);
  }
  return tabs.filter((t) => t.available()).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

const modules = import.meta.glob<{ default?: FastqSourceTab }>("./tabs/*.tsx", { eager: true });

export const fastqSourceTabs: FastqSourceTab[] = buildSourceTabList(
  Object.values(modules).flatMap((m) => (m.default ? [m.default] : []))
);
