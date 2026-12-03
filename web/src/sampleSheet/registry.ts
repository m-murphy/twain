import type { SampleSheetProducer, SampleSheetSniffer } from "./types";

const producerModules = import.meta.glob<{ producer: SampleSheetProducer }>("./producers/*.{ts,tsx}", {
  eager: true,
});
const snifferModules = import.meta.glob<{ sniffer: SampleSheetSniffer }>("./sniffers/*.ts", { eager: true });

/** Sample-sheet layer producers discovered from `./producers/`, in `order`. */
export function listSampleSheetProducers(): SampleSheetProducer[] {
  return Object.values(producerModules)
    .map((m) => m.producer)
    .filter((p): p is SampleSheetProducer => Boolean(p))
    .sort((a, b) => a.order - b.order);
}

/** File sniffers discovered from `./sniffers/`, in `order`. */
export function listSampleSheetSniffers(): SampleSheetSniffer[] {
  return Object.values(snifferModules)
    .map((m) => m.sniffer)
    .filter((s): s is SampleSheetSniffer => Boolean(s))
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
}
