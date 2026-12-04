# `twain-web` (`https://twain.eppi.center`)

Local-first Progressive Web App for running `twain` (Two-read Amplicon Inference) on MADHatTeR, PfPHAST, and custom amplicon panels completely inside the browser via WebAssembly, Web Workers, `FileReaderSync`, OPFS, and IndexedDB.

## Features

- **Local-first privacy:** FASTQs are processed in Web Workers on the user's device. Data only flows *in* from sources the user chooses, and twain only uploads to destinations the user picks. See [Privacy and Content Security Policy](#privacy-and-content-security-policy).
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

Deploy `web/dist/` to any static host (Cloudflare Pages, Netlify, S3 + CloudFront, GitHub Pages). No backend and **no COOP/COEP headers** are required. The build writes `dist/_headers` (CSP plus `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`) for header-capable hosts such as Cloudflare Pages and Netlify, and injects the same CSP into `dist/index.html` as a `<meta>` tag.

## Privacy and Content Security Policy

twain runs entirely in the browser. No sequencing reads, alleles, sample names, or lab metadata ever leave your device unless you explicitly export them.

- **Data flows in only from sources you choose:** local files you pick, or a remote source you sign in to or paste a link for (BaseSpace, S3-compatible presigned URLs, Google Drive, ENA).
- **Data flows out only to destinations you pick:** a ZIP download, or an export destination you choose and authorise. No lab data is uploaded by default. (Official builds on `twain.eppi.center` optionally send opt-out anonymous usage counts; see [Anonymous usage counts](#anonymous-usage-counts-optional) below.)

### BaseSpace access

twain asks BaseSpace for read-only access, one resource at a time:

- `browse global` when you sign in, to list your projects.
- `read project <id>` when you open a project, to list and stream its FASTQ datasets and look for the run's `SampleSheet.csv` in the same project.
- `read run <id>` only if the sheet isn't reachable with project access. The prompt names the run, and twain uses the access only to read `SampleSheet.csv` from the run's root folder. You can decline it and upload a sheet yourself.

twain never asks for `read global`, `write`, or `create` scopes, and the auth worker ([`basespace-auth-worker/`](basespace-auth-worker/)) rejects them. Tokens stay in the browser tab's session storage. The worker handles only the OAuth code exchange; no BaseSpace data passes through it.

Maintainers: the BaseSpace app registration must have run scope enabled, or BaseSpace refuses `read run <id>` requests.

The Content Security Policy (CSP) enforces this at the browser level. `connect-src` lists every remote origin the page may fetch from, and there is no `https:` wildcard. All remote origins are declared in one registry, [`src/lib/csp/registry.ts`](src/lib/csp/registry.ts), with the owning integration and a reason. The build generates both `dist/_headers` and the `<meta http-equiv="Content-Security-Policy">` tag from it (`frame-ancestors 'none'` is header-only, because `<meta>` can't carry it). The dev server doesn't get the `<meta>` CSP, because Vite HMR needs inline scripts and `ws:`. `isOriginAllowed` ([`src/lib/csp/allowed.ts`](src/lib/csp/allowed.ts)) checks a URL against the deployed `connect-src`. It's exposed for integrations, so they can check a host before requesting it.

### Allowed remote origins

Base policy: `default-src 'self'`, `script-src 'self' 'wasm-unsafe-eval'`, `worker-src 'self' blob:`, `style-src 'self' 'unsafe-inline'`, `img-src 'self' data: blob:`, `connect-src 'self'`, `frame-src 'self'`, `font-src 'self'`, `object-src 'none'`, `base-uri 'self'`.

**BaseSpace**

| Directive | Origin | Why |
| --- | --- | --- |
| `connect-src` | `https://twain-basespace-auth.cloudflare-35b.workers.dev` | OAuth token exchange proxy for BaseSpace sign-in (holds the client secret). |
| `connect-src` | `https://*.basespace.illumina.com` | BaseSpace API in every region. |
| `connect-src` | `https://*.amazonaws.com` | BaseSpace serves file content from presigned S3 URLs. Also covers AWS S3 buckets in every region, virtual-hosted and path-style. |

**S3-compatible storage (presigned URLs)** (AWS S3 is covered by `https://*.amazonaws.com` above)

| Directive | Origin | Why |
| --- | --- | --- |
| `connect-src` | `https://*.r2.cloudflarestorage.com` | Cloudflare R2. |
| `connect-src` | `https://storage.googleapis.com` | Google Cloud Storage, path-style. |
| `connect-src` | `https://*.storage.googleapis.com` | Google Cloud Storage, virtual-hosted style. |

**Google Drive and Sheets**

| Directive | Origin | Why |
| --- | --- | --- |
| `connect-src` | `https://www.googleapis.com` | Drive API (listing, FASTQ download, run export and import). |
| `connect-src` | `https://sheets.googleapis.com` | Sheets API (read sample sheets, write QC status back). |
| `connect-src` | `https://oauth2.googleapis.com` | OAuth token endpoint. |
| `connect-src` | `https://accounts.google.com` | Google Identity Services token client. |
| `script-src` | `https://accounts.google.com/gsi/client` | Google Identity Services library. |
| `script-src` | `https://apis.google.com` | Google API loader for the Drive Picker. |
| `frame-src` | `https://accounts.google.com` | Sign-in and consent frames. |
| `frame-src` | `https://docs.google.com` | Drive Picker. |
| `frame-src` | `https://drive.google.com` | Drive Picker. |
| `img-src` | `https://*.googleusercontent.com` | Account avatars and Drive thumbnails. |

**ENA (European Nucleotide Archive)**

| Directive | Origin | Why |
| --- | --- | --- |
| `connect-src` | `https://www.ebi.ac.uk` | ENA Portal and Browser APIs. |
| `connect-src` | `https://ftp.sra.ebi.ac.uk` | FASTQ downloads over HTTPS. No `ftp:` and no `*.ebi.ac.uk`. |

ENA works without a proxy only because both hosts send `Access-Control-Allow-Origin: *`, including for `Range` requests. Before a release, or when a user reports that ENA lookups or downloads fail, run the live check (it's skipped in the default test run):

```sh
ENA_LIVE=1 pnpm --dir web exec vitest run test/enaLive.test.ts
```

**Build-time service origins (conditional)**

These are added to `connect-src` only when the build sets the variable, and are absent otherwise.

| Directive | Origin | Why |
| --- | --- | --- |
| `connect-src` | origin of `VITE_ANALYTICS_URL` | Anonymous usage counts. See [Anonymous usage counts](#anonymous-usage-counts-optional). |
| `connect-src` | origin of `VITE_SRA_PROXY_URL` | `.sra` run files from AWS Open Data through the SRA proxy. See [AWS Open Data fast path](#aws-open-data-fast-path-optional). |

### Self-hosting: extra `connect-src` origins

To use an endpoint that isn't listed (MinIO, an on-premises object store, another presigned host), build your own copy with `VITE_EXTRA_CONNECT_ORIGINS`:

```sh
VITE_EXTRA_CONNECT_ORIGINS="https://minio.lab.example.org:9000 https://*.s3.example.net" pnpm build
```

Separate values with commas or whitespace. Each value must be `https://host[:port]` (a leading `*.` wildcard is allowed) with no path. Anything else, including `http:` origins, fails the build. A source without a port matches only port 443, so list non-default ports explicitly.

### Google Drive and Sheets configuration

Google features appear only when all three of these build-time values are set: the "Google Drive" FASTQ source, sample sheets imported from Google Sheets (with QC status written back to the sheet), and saving runs to Google Drive or importing them from it. If any is missing, every Google entry point is hidden.

| Variable | Value |
| --- | --- |
| `VITE_GOOGLE_CLIENT_ID` | OAuth 2.0 client ID (type "Web application"). Add each site origin, for example `https://twain.eppi.center` and `http://localhost:5173`, under **Authorized JavaScript origins**. |
| `VITE_GOOGLE_API_KEY` | Browser API key restricted to the Google Picker API and to your site's HTTP referrers. |
| `VITE_GOOGLE_PROJECT_NUMBER` | The Google Cloud project number. The Picker uses it as `appId` so `drive.file` grants apply to picked files. |

```sh
VITE_GOOGLE_CLIENT_ID=123-abc.apps.googleusercontent.com \
VITE_GOOGLE_API_KEY=AIza... \
VITE_GOOGLE_PROJECT_NUMBER=123456789012 \
pnpm build
```

The GitHub Pages workflow reads the same names from repository variables (**Settings → Secrets and variables → Actions → Variables**). None of them is a secret: they ship in the page.

twain requests only `openid email profile https://www.googleapis.com/auth/drive.file`, so it sees only files you pick or that twain creates. The access token and profile live in memory and `sessionStorage` for the current tab. They're never written to IndexedDB, OPFS, run records, exports or provenance. **Disconnect** revokes the token. Identity Services loads only when you open a Google feature.

### Anonymous usage counts (optional)

When built with `VITE_ANALYTICS_URL` pointing at [`usage-worker/`](usage-worker/) (a Cloudflare Worker + D1 receiver), `twain-web` automatically adds that receiver's origin to `connect-src` and sends anonymous, schema-allowlisted usage counts (panels, sample & read-pair totals, exports, views, and edge-derived country codes — never FASTQs, sequences, sample names, run names, filenames, cookies, or IPs).

- **Opt-out & privacy controls:** Users see a subtle first-visit notice with one-click **Turn off**, and can inspect exact JSON payloads or toggle reporting anytime from the shield icon in the sidebar or **Panels & Priors**. Global Privacy Control and Do Not Track disable reporting automatically.
- **Offline PWA support:** Sanitized records generated while offline are queued in `localStorage` (capped at 50) and flushed when back online, or cleared immediately if the user opts out.
- **Off by default in custom builds:** Leave `VITE_ANALYTICS_URL` unset to keep all usage reporting disabled. See [`usage-worker/README.md`](usage-worker/README.md) for Cloudflare D1 setup and funder SQL queries.

### AWS Open Data fast path (optional)

Many ENA runs are mirrored as NCBI `.sra` files in the AWS Open Data bucket `sra-pub-run-odp`, which downloads far faster than ENA's FASTQ host. The bucket sends no CORS headers, so the browser reaches it through [`sra-odp-proxy/`](sra-odp-proxy/), a small Cloudflare Worker that streams only `https://sra-pub-run-odp.s3.amazonaws.com/sra/{ACC}/{ACC}` for a validated run accession, to allowed origins only.

Build with `VITE_SRA_PROXY_URL` set to the deployed Worker, for example `https://twain-sra-odp-proxy.<account>.workers.dev`. The build adds its origin to `connect-src` (the `<meta>` CSP, `_headers` and `isOriginAllowed`), and fails if the value isn't HTTPS (plain HTTP is allowed only for `localhost`), includes credentials, or has a query string. Leave it unset to keep ENA FASTQ downloads only, with the CSP unchanged. The GitHub Pages workflow reads it from repository variables.

To check a deployed proxy against the real bucket (skipped in the default test run):

```sh
SRA_PROXY_LIVE_URL=https://twain-sra-odp-proxy.<account>.workers.dev pnpm --dir web/sra-odp-proxy smoke
```

### GitHub Pages caveat: worker fetches

GitHub Pages ignores `_headers`, so on GitHub Pages the CSP comes only from the `<meta>` tag. A `<meta>` CSP covers the document only. Dedicated Web Workers take their CSP from their script's response headers, which GitHub Pages can't set, so fetches made inside workers (for example, FASTQ downloads) are not CSP-restricted there. A header-capable host such as Cloudflare Pages or Netlify serves `_headers` and enforces the policy for both the page and its workers.
