/**
 * twain-ts: local-first streaming TypeScript SDK for `twain` MAD4HatTeR allele calling.
 *
 * - Browser apps (e.g. `pmo-builder`): `createBrowserRunner()` runs parallel Web Workers with
 *   `FileReaderSync` chunked streaming and OPFS scratch storage (no SharedArrayBuffer needed).
 * - Node.js / Vitest / single-worker contexts: `createDirectRunner()` (or `createNodeRunner()`
 *   from `twain-ts/node`).
 * - Typed parsers (`parseCallsTsv`, `parseSamplesTsv`, `parseAlleleDataTsv`,
 *   `buildReadCountsByStage`) bridge cleanly into `pmotools-ts` builders.
 */

export * from "./types.js";
export * from "./parsers.js";
export * from "./storage.js";
export { createDirectRunner, initWasm, type DirectRunnerOptions } from "./direct.js";
export { createBrowserRunner, type BrowserRunnerOptions } from "./browser.js";
