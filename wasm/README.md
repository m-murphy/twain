# `twain-wasm`

WebAssembly bindings for running the full `twain` MAD4HatTeR allele-calling pipeline locally in
the browser (or Node.js) with **constant-memory chunked streaming** and **OPFS scratch storage**.

## Build

Requires `wasm-pack` and the `wasm32-unknown-unknown` Rust target:

```sh
cd wasm
wasm-pack build --release --target web --out-dir pkg-web
wasm-pack build --release --target nodejs --out-dir pkg-node
# For Vite / webpack / PMOTools bundler integration:
wasm-pack build --release --target bundler --out-dir pkg-bundler
```

The optimized release binary is ~618 KB uncompressed (~261 KB gzipped) with zero C dependencies.

## End-to-end parity & benchmark test (Node.js)

Streams real paired-end `.fastq.gz` files in chunks via `fs.readSync`, runs the full pipeline in
WASM, and asserts byte-for-byte identity against the native `twain` CLI on `calibration.tsv`,
`samples.tsv`, `calls.tsv`, `allele_data.txt`, `allele_data_collapsed.txt`, and
`masked.alignments.txt`:

```sh
node wasm/test_node.mjs [optional_fastq_dir]
```

The `.sra` mode runs `demux_sra_stream` on the gated SRA fixtures (`scripts/fetch-sra-fixtures.sh`).
It checks that the evidence bytes equal the FASTQ path's on ENA's reads, that native `--sra` derep
stores equal native `-1`/`-2` ones, and that native calibration and calls on them equal WASM's. It
also fails if the `.sra` path's linear-memory growth exceeds the FASTQ path's by more than 10 MB.
Each run is checked on its own. `TWAIN_SRA_ACCESSIONS` (comma-separated) picks the runs; the
default is all three fixtures:

```sh
TWAIN_SRA_FIXTURE_DIR=path/to/fixtures node wasm/test_node.mjs --sra
```

## Provenance input-source contract test (Node.js)

Checks that `build_plate_provenance_json` accepts, validates, and deterministically emits the
trailing optional `input_sources_json` argument (and rejects unknown keys). Needs only `pkg-node`:

```sh
node wasm/test_provenance_node.mjs
```

## Browser demo (Web Workers + `FileReaderSync` + OPFS)

```sh
python3 -m http.server 8080 --directory wasm
# Open http://localhost:8080/demo/
```

No `SharedArrayBuffer` or COOP/COEP headers are required: each Web Worker streams one sample's
`.fastq.gz` pair via `FileReaderSync`, writes a compact zlib-compressed Pass-1 blob (~0.4 MB) to
OPFS, and later calls samples independently using the pinned run calibration (R7).

## Streaming API surface

- `demux_and_merge_stream(readR1, readR2, sample, ampliconInfoTsv, referenceFasta?, optionsJson?)`
  - `readR1(offset, len) -> Uint8Array` synchronous chunk reader (`FileReaderSync` in a Web Worker)
  - Returns `{ evidence_bytes, summary_json }`
- `new WasmCalibrationBuilder(runName, minParent?)`
  - Two-pass streaming: `observe_majors(bytes)` → `begin_counts()` → `observe_counts(bytes)` → `finish() -> calibrationTsv`
- `new WasmCaller(calibrationTsv, dbTsv?, optionsJson?)`
  - `call_sample(sample, evidenceBytes, density?)` → `{ clusters_rows, calls_rows, sample_row, summary_json }`
- `annotate_clusters(clustersTsv, referenceFasta, ampliconInfoTsv, trfMaskFasta?, optionsJson?)`
  - Returns `{ allele_data, allele_data_collapsed, alignments, alignments_filename }`
