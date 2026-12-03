# `twain-ts`

Local-first streaming TypeScript SDK for `twain` MAD4HatTeR amplicon allele calling
(WebAssembly + Web Workers + OPFS). Matches the toolchain conventions of `pmotools-ts` and
`pmo-builder` (`pnpm`, ESM, TypeScript 7 strict mode, Vitest, Vite 8).

## Build & test

```sh
cd ts
pnpm install
pnpm build:wasm   # compiles ../wasm -> ./wasm/ (~665 KB / ~280 KB gzipped)
pnpm typecheck
pnpm build        # compiles ./src -> ./dist/
pnpm test         # unit tests + 8-file byte-for-byte parity test vs native twain
```

## Browser usage (`pmo-builder` / Vite 8)

No custom Vite plugins, `SharedArrayBuffer`, or COOP/COEP headers are needed:

```ts
import {
  buildReadCountsByStage,
  createBrowserRunner,
  pairFastqFiles,
  parseAlleleDataTsv,
  parseCallsTsv,
  parseSamplesTsv,
} from "twain-ts";

const runner = createBrowserRunner({ workers: 4 });
const samples = pairFastqFiles(selectedFiles);

const session = await runner.runPlate({
  runName: "MY_RUN",
  samples,
  panel: { ampliconInfoTsv, referenceFasta },
  dbTsv,
  demux: { chemistry: "auto" },
  call: { log10p: 5.0, kappa: 0.03 },
  contamination: true,
  onProgress: (ev) => console.log(ev.stage, ev.completed, "/", ev.total),
});

// Structured records for QC UI & pmotools-ts builders
const calls = parseCallsTsv(session.result.callsTsv);
const sampleQc = parseSamplesTsv(session.result.samplesTsv);
const alleles = parseAlleleDataTsv(session.result.annotate!.alleleDataTsv);
const stageCounts = buildReadCountsByStage(session.result.demuxSummaries, session.result.callsTsv);

// Instant Pass-2 re-call from OPFS scratch blobs (zero FASTQ re-streaming)
const recalled = await session.recall({ call: { log10p: 4.5 } });

await session.dispose(); // deletes OPFS scratch blobs
runner.terminate();
```

## Demux options

`demux` takes a `DemuxOptions` object. Every field is optional; unset fields use the defaults
below. The WASM rejects unknown keys, so removed options fail loudly instead of being ignored.

| Option | Default | Meaning |
| --- | --- | --- |
| `chemistry` | `"auto"` | Per-file trimming chemistry: `"auto"` (detected from the FASTQ header, binned Q-scores, or poly-G tails), `"2colour"` (NextSeq/NovaSeq poly-G trimming), or `"4colour"`. |
| `primerErrors` | `1` | Primer mismatches allowed per primer: `0` = exact, an integer ≥ 1 = count, `0 < x < 1` = rate. |
| `quality` | `20` | Quality cutoff for the single 3′ trim. |
| `minLen` | `50` | Drop pairs where either read is shorter than this after trimming. |
| `maxEe` | `3` | Pass-1 overlap-aware expected-error cap per merged pair. |
| `keepPhix` | `false` | Keep reads that match the phiX genome. |

Each `DemuxSummary` in `result.demuxSummaries` reports the read funnel for one sample, the
chemistry actually used (`nextseqUsed`, `chemistrySource`), and the instrument, flowcell, and
sequencing run read from the FASTQ headers. The counters satisfy:

- `inputPairs = droppedNoFwdPrimer + droppedNoRevPrimer + droppedMismatchedPrimers + droppedAmbiguousPrimer + droppedPrimerDimer + demuxedPairs`
- `demuxedPairs = droppedShort + droppedPhix + filteredPairs`
- `pairsIn = pairsMerged + pairsJoined + pairsDroppedShort + pairsDroppedOverlap + pairsDroppedN + pairsDroppedEe`

`buildReadCountsByStage` reduces these to `{ sample, inputPairs, demuxedPairs, filteredPairs,
keptPairs, calledPairs }`, where `keptPairs = pairsMerged + pairsJoined`.

`result.provenance` (schema version 2) records the requested options as
`demux: { chemistry, primer_errors, min_len, quality, rm_phix }` and `pass1: { max_ee }`.

## Node.js usage (`twain-ts/node`)

```ts
import { createNodeRunner, openFastqChunkSource } from "twain-ts/node";

const runner = await createNodeRunner();
const session = await runner.runPlate({
  samples: [{ sample: "S1", r1: openFastqChunkSource("S1_R1.fastq.gz"), r2: openFastqChunkSource("S1_R2.fastq.gz") }],
  panel: { ampliconInfoTsv, referenceFasta },
  contamination: true,
});
```
