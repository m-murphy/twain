import type { VitePWAOptions } from "vite-plugin-pwa";

/**
 * Service worker (Workbox) options. Precache only; there are deliberately no
 * `runtimeCaching` rules that match remote integration origins, so tokens and
 * multi-GB FASTQs never land in the PWA cache (enforced by test/csp.test.ts).
 */
export const workboxOptions: NonNullable<VitePWAOptions["workbox"]> = {
  globPatterns: ["**/*.{js,css,html,svg,wasm,json}"],
  globIgnores: ["version.json"],
  navigateFallbackDenylist: [/^\/version\.json$/, /^\/privacy\.html$/],
  maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
  cleanupOutdatedCaches: true,
};
