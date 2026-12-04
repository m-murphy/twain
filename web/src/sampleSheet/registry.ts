import { discoverPlugins } from "../lib/discoverPlugins";
import type { SampleSheetProducer } from "./types";

export { listSampleSheetSniffers } from "./sniffersRegistry";

const producerModules = import.meta.glob<{ default?: SampleSheetProducer }>("./producers/*.{ts,tsx}", {
  eager: true,
});

export function listSampleSheetProducers(): SampleSheetProducer[] {
  return discoverPlugins(producerModules, (p) => p.kind, "sample-sheet producer").sort((a, b) => a.order - b.order);
}
