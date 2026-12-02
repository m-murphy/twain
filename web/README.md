# `twain-web` (`https://twain.eppi.center`)

Local-first Progressive Web App for running `twain` (Two-read Amplicon Inference) on MADHatTeR, PfPHAST, and custom amplicon panels completely inside the browser via WebAssembly, Web Workers, `FileReaderSync`, OPFS, and IndexedDB.

## Features

- **Zero-upload privacy:** Raw `.fastq.gz` files are streamed in chunks inside Web Workers and never leave the user's device. Enforced via CSP (`connect-src 'self'`) in `public/_headers`.
- **Embedded MADHatTeR & PfPHAST panels:** All 15 pools from `../panel/` are synced at build time (`scripts/sync-panels.mjs`) and precached offline by the Service Worker, with automatic `target_name` deduplication (e.g., `D1.1 + R1.2` merges the 3 shared `ldh` targets into 214 unique loci) plus custom panel upload.
- **Persistent local storage & instant Re-call:** Runs, QC metrics, and compressed outputs are stored in IndexedDB + OPFS. Retaining compact Pass-1 `.tpe1` blobs (~0.4 MB/sample) enables instant re-calling with different `db.tsv` allele priors or `log10p` thresholds without re-demuxing.
- **Built-in QA/QC:** Pass rate, median depth, cross-talk rate, negative/positive control checks, six-stage read-loss funnel (kept, no primer, primer mismatch/ambiguous, short/PhiX, low quality, unmerged) that sums to input pairs, 96-well spatial plate map (or ranked sample QC strip when no plate map is provided, with post-run plate-map attachment), searchable per-sample allele inspector, and sortable per-locus dropout table.
- **Memory-bounded batch execution:** Workers load `db.tsv` snapshots directly from OPFS once per worker (avoiding per-sample structured clones) and auto-recycle if `WebAssembly.Memory` exceeds 160 MB after an unusually deep sample.

## Development & Build

Ensure the WASM web bundle (`../ts/wasm`) is built first (`pnpm --dir ../ts build:wasm`), then:

```sh
cd web
pnpm install
pnpm dev       # local dev server
pnpm test      # unit tests
pnpm build     # sync panels, typecheck, and produce static dist/ PWA
```

## Deploying to `https://twain.eppi.center`

Deploy `web/dist/` to any static host (Cloudflare Pages, Netlify, S3 + CloudFront, GitHub Pages). No backend and **no COOP/COEP headers** are required. `public/_headers` ships strict CSP headers for Cloudflare Pages / Netlify.
