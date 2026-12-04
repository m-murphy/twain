import { discoverPlugins } from "../lib/discoverPlugins";
import type { SampleSheetSniffer } from "./types";

const snifferModules = import.meta.glob<{ default?: SampleSheetSniffer }>("./sniffers/*.ts", { eager: true });

export function listSampleSheetSniffers(): SampleSheetSniffer[] {
  return discoverPlugins(snifferModules, (s) => s.id, "sample-sheet sniffer").sort(
    (a, b) => (a.order ?? 100) - (b.order ?? 100)
  );
}
