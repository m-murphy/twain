# `teaparty-ts`

Local-first streaming TypeScript SDK for `teaparty` MAD4HatTeR amplicon allele calling
(WebAssembly + Web Workers + OPFS). Matches the toolchain conventions of `pmotools-ts` and
`pmo-builder` (`pnpm`, ESM, TypeScript 7 strict mode, Vitest, Vite 8).

## Build & test

```sh
cd ts
pnpm install
pnpm build:wasm   # compiles ../wasm -> ./wasm/ (~665 KB / ~280 KB gzipped)
pnpm typecheck
pnpm build        # compiles ./src -> ./dist/
pnpm test         # unit tests + 8-file byte-for-byte parity test vs native teaparty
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
} from "teaparty-ts";

const runner = createBrowserRunner({ workers: 4 });
const samples = pairFastqFiles(selectedFiles);

const session = await runner.runPlate({
  runName: "MY_RUN",
  samples,
  panel: { ampliconInfoTsv, referenceFasta },
  dbTsv,
  demux: { nextseq: true },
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

## Node.js usage (`teaparty-ts/node`)

```ts
import { createNodeRunner, openFastqChunkSource } from "teaparty-ts/node";

const runner = await createNodeRunner();
const session = await runner.runPlate({
  samples: [{ sample: "S1", r1: openFastqChunkSource("S1_R1.fastq.gz"), r2: openFastqChunkSource("S1_R2.fastq.gz") }],
  panel: { ampliconInfoTsv, referenceFasta },
  contamination: true,
});
```
