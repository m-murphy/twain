# twain SRA proxy

A Cloudflare Worker that lets `twain-web` read public NCBI `.sra` run files from
the AWS Open Data bucket `sra-pub-run-odp`. The bucket sends no CORS headers and
rejects browser preflights, so the browser can't fetch it directly.

## Contract

- `GET|HEAD /sra/{ACC}`, where `ACC` matches `^[SED]RR\d{1,12}$`, streams
  `https://sra-pub-run-odp.s3.amazonaws.com/sra/{ACC}/{ACC}`. Any other value
  under `/sra/`, or a query string, returns `400`. Other paths return `404`.
- Only a single `Range` (`bytes=a-b`, `bytes=a-` or `bytes=-n`) goes upstream.
  Redirects aren't followed, and Cloudflare's cache is bypassed.
- Upstream `200`, `206`, `304`, `404` and `416` pass through, and `403` becomes
  `404` (not in ODP). Other `4xx` and `3xx` become `502`, `504` stays `504`, and
  other `5xx` or network errors become `502`.
- Response headers: `Content-Length`, `Content-Range`, `Accept-Ranges`, `ETag`,
  `Last-Modified`, plus `Content-Type: application/octet-stream` and
  `Cache-Control: no-store`.
- CORS: origins in `ALLOWED_ORIGINS` (comma or whitespace separated), plus
  `http://localhost` and `http://127.0.0.1` when `ALLOW_LOOPBACK = "true"`. A
  disallowed `Origin` gets `403` with no CORS headers. Requests with no `Origin`
  are served, since the data is public.
- `GET /health` returns `200`. Methods other than `GET`, `HEAD` and `OPTIONS`
  return `405`.

It needs no secrets and no bindings. The production origin is in
`wrangler.jsonc`.

## Develop and test

```sh
pnpm install
pnpm test        # handler tests against a stubbed upstream
pnpm typecheck
pnpm dev         # local Worker on http://localhost:8787
```

The live smoke check runs `HEAD`, a `Range` GET, a preflight and a missing run
through a running proxy against the real bucket. It's skipped unless
`SRA_PROXY_LIVE_URL` is set:

```sh
SRA_PROXY_LIVE_URL=https://twain-sra-odp-proxy.<account>.workers.dev pnpm smoke
SRA_PROXY_LIVE_URL=http://localhost:8787 SRA_PROXY_LIVE_ORIGIN=http://localhost:5173 pnpm smoke
```

## Deploy

`.github/workflows/deploy-pages.yml` deploys the Worker on pushes to `main`
after its tests and typecheck, when the `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` secrets are set. It skips the step otherwise. To deploy
by hand, run `pnpm deploy`.

To switch the fast path on, set the repository variable `VITE_SRA_PROXY_URL` to
the Worker URL, for example `https://twain-sra-odp-proxy.<account>.workers.dev`,
and re-run the deploy workflow. Remove the variable to switch it off.

Before turning it on in production, check the Cloudflare plan against the
expected monthly egress. Cloudflare's terms discourage serving large amounts of
binary content through Workers on some plans.
