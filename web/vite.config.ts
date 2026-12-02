import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: "prompt",
      includeAssets: ["favicon.svg"],
      manifest: {
        name: "twain — MADHatTeR Amplicon Calling",
        short_name: "twain",
        description:
          "Local-first paired-end amplicon haplotype calling and QA/QC in WebAssembly (UCSF EPPIcenter).",
        start_url: "/",
        scope: "/",
        display: "standalone",
        background_color: "#0f1117",
        theme_color: "#2563eb",
        icons: [
          {
            src: "favicon.svg",
            sizes: "any",
            type: "image/svg+xml",
            purpose: "any maskable",
          },
        ],
      },
      workbox: {
        globPatterns: ["**/*.{js,css,html,svg,wasm,json}"],
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        cleanupOutdatedCaches: true,
      },
    }),
  ],
  resolve: {
    alias: {
      "@twain-wasm": path.resolve(__dirname, "../ts/wasm/twain_wasm.js"),
    },
  },
  worker: {
    format: "es",
  },
  server: {
    fs: {
      allow: [path.resolve(__dirname, "..")],
    },
  },
  build: {
    target: "es2022",
    sourcemap: false,
  },
});
