# `twain-usage` — Usage Telemetry Receiver

A small Cloudflare Worker with a D1 database that receives anonymous usage
records from `twain-web` (`https://twain.eppi.center`) and stores daily
aggregate counts and totals.

It is a standalone project beside `basespace-auth-worker/`: its dependencies are
isolated from `twain-web`, it holds no OAuth or user secrets, and it keeps
`observability.enabled = false` so Cloudflare Workers Logs never capture IPs.

## What it stores

Two D1 tables ([migrations/0001_counts.sql](migrations/0001_counts.sql)):

- `counts (day, metric, value, n)` — daily counts of allowlisted categorical
  facts (`kind`, `panel`, `source`, `platform`, `chemistry`, `verdict`,
  `samplesBucket`, `views`, `exports`, `actions`, `errors`, `geo.visit_country`,
  `geo.run_country`).
- `totals (day, metric, total, n)` — daily cumulative numeric sums + observation
  counts. `run.*` throughput totals (`run.samples`, `run.samplesPassed`,
  `run.failedSamples`, `run.readPairs`, `run.mergedPairs`, `run.loci`,
  `run.calls`, `run.elapsedSec`) and `geo.run_country` are recorded **only**
  for completed `new-run` executions so re-calls, re-annotations, failed runs,
  and cancellations never double-count or skew averages. Re-call and
  re-annotation durations are tracked separately (`recall.elapsedSec`,
  `reannotate.elapsedSec`), alongside `session.durationSec` (active foreground
  time) and `session.exports`.

The Worker enforces `ALLOWED_ORIGINS` (`https://twain.eppi.center`, plus
localhost when `ALLOW_LOOPBACK = "true"`), never reads IP addresses,
`User-Agent`, `Accept-Language`, `Referer`, or cookies, and reads only
Cloudflare's edge `request.cf.country` (2-letter ISO code derived at the edge
without storing IPs) for aggregate country-level reach. Every field is checked
against [src/allowed-facts.json](src/allowed-facts.json), which is generated
from `web/src/analytics/vocabulary.ts`.

> **Offline attribution note:** Records queued while the installed PWA is
> offline are dated and attributed to the country of the network from which
> they are later flushed. For labs that run offline for days or weeks, daily
> series will reflect the sync day rather than the execution day.

## One-time Cloudflare setup

Use the same Cloudflare account you already use for `pmo-builder` or
`twain-basespace-auth`:

```bash
cd web/usage-worker
pnpm install
pnpm exec wrangler d1 create twain-usage
```

Copy the returned `database_id` UUID into `web/usage-worker/wrangler.jsonc`,
then apply the initial migration and deploy:

```bash
pnpm migrate:remote
pnpm deploy
```

Note the deployed Worker URL (for example
`https://twain-usage.<account>.workers.dev`).

## Switching it on in GitHub Actions

In the GitHub repository (**Settings → Secrets and variables → Actions**):

1. **Secrets** (for automatic lockstep Worker deploys from `.github/workflows/deploy-pages.yml`):
   - `CLOUDFLARE_API_TOKEN` (account permissions: *Workers Scripts: Edit*, *D1: Edit*, *Account Settings: Read*)
   - `CLOUDFLARE_ACCOUNT_ID`
2. **Variables**:
   - `VITE_ANALYTICS_URL` = `https://twain-usage.<account>.workers.dev`

The deploy workflow automatically applies D1 migrations and deploys
`web/usage-worker` *before* building and publishing `twain-web`, so the
receiver's `allowed-facts.json` is always in sync with the client.

To disable usage reporting, remove `VITE_ANALYTICS_URL` and re-run the deploy
workflow.

## Querying funder impact stats

Quick built-in scripts (from `web/usage-worker/`):

```bash
pnpm summary    # cumulative totals & averages (samples, read pairs, calls, runtime)
pnpm counts     # all categorical counts (runs, panels, sources, exports, views)
pnpm countries  # country-level reach for visits and completed runs
```

Example SQL queries for grant reports:

```bash
# Headline totals over a grant period
pnpm exec wrangler d1 execute twain-usage --remote --command "
  SELECT metric, SUM(total) AS total, SUM(n) AS n, ROUND(1.0 * SUM(total) / SUM(n), 1) AS avg_per_event
  FROM totals
  WHERE day >= '2026-01-01'
  GROUP BY metric
  ORDER BY metric;
"

# Monthly completed runs, samples, and read pairs
pnpm exec wrangler d1 execute twain-usage --remote --command "
  SELECT substr(day, 1, 7) AS month,
         SUM(CASE WHEN metric = 'run.samples' THEN n ELSE 0 END) AS runs,
         SUM(CASE WHEN metric = 'run.samples' THEN total ELSE 0 END) AS samples,
         SUM(CASE WHEN metric = 'run.readPairs' THEN total ELSE 0 END) AS read_pairs
  FROM totals
  GROUP BY month
  ORDER BY month;
"

# Panel & input source breakdown
pnpm exec wrangler d1 execute twain-usage --remote --command "
  SELECT metric, value, SUM(n) AS n
  FROM counts
  WHERE metric IN ('panel', 'source', 'platform', 'exports')
  GROUP BY metric, value
  ORDER BY metric, n DESC;
"

# Geographic reach (distinct countries running twain)
pnpm exec wrangler d1 execute twain-usage --remote --command "
  SELECT value AS country, SUM(n) AS runs
  FROM counts
  WHERE metric = 'geo.run_country'
  GROUP BY value
  ORDER BY runs DESC;
"
```

## Updating the schema

Whenever `web/src/analytics/vocabulary.ts` changes, regenerate
`src/allowed-facts.json` and run tests:

```bash
pnpm --dir web sync:analytics && pnpm --dir web test
```
