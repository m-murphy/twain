/** Discovers FASTQ source tab plug-ins from `./tabs/*.tsx` at build time. */
import { assertUniquePluginIds, discoverPlugins } from "../lib/discoverPlugins";
import type { FastqSourceTab } from "./sourceTab";

const LABEL = "FASTQ source tab";

export function buildSourceTabList(tabs: readonly FastqSourceTab[]): FastqSourceTab[] {
  assertUniquePluginIds(tabs, (t) => t.id, LABEL);
  return tabs.filter((t) => t.available()).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

const modules = import.meta.glob<{ default?: FastqSourceTab }>("./tabs/*.tsx", { eager: true });

export const fastqSourceTabs: FastqSourceTab[] = buildSourceTabList(discoverPlugins(modules, (t) => t.id, LABEL));
