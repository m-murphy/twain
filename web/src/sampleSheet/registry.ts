import { discoverPlugins } from "../lib/discoverPlugins";
import type { SampleSheetProducer, SampleSheetSniffer } from "./types";

const producerModules = import.meta.glob<{ default?: SampleSheetProducer }>("./producers/*.{ts,tsx}", {
  eager: true,
});
const snifferModules = import.meta.glob<{ default?: SampleSheetSniffer }>("./sniffers/*.ts", { eager: true });

/** Sample-sheet layer producers discovered from `./producers/`, in `order`. */
export function listSampleSheetProducers(): SampleSheetProducer[] {
  return discoverPlugins(producerModules, (p) => p.kind, "sample-sheet producer").sort((a, b) => a.order - b.order);
}

/** File sniffers discovered from `./sniffers/`, in `order`. */
export function listSampleSheetSniffers(): SampleSheetSniffer[] {
  return discoverPlugins(snifferModules, (s) => s.id, "sample-sheet sniffer").sort(
    (a, b) => (a.order ?? 100) - (b.order ?? 100)
  );
}
