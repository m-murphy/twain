import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadEnv, type Plugin } from "vite";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";
import { twainCspPlugin } from "./build/cspPlugin";
import { workboxOptions } from "./build/pwaWorkbox";

interface BuildInfo {
  appVersion: string;
  engineVersion: string;
  commit: string;
  shortCommit: string;
  commitDate: string;
  buildTime: string;
  dirty: boolean;
  repoUrl: string;
}

function safeGit(cmd: string, cwd: string): string {
  try {
    return execSync(cmd, { cwd, stdio: ["ignore", "pipe", "ignore"] })
      .toString("utf8")
      .trim();
  } catch {
    return "";
  }
}

function readCargoVersion(cargoTomlPath: string): string {
  try {
    const text = fs.readFileSync(cargoTomlPath, "utf8");
    const pkgBlock = text.split(/^\[package\]/m)[1]?.split(/^\[/m)[0] ?? text;
    const m = pkgBlock.match(/^\s*version\s*=\s*"([^"]+)"/m);
    return m?.[1] ?? "0.1.0";
  } catch {
    return "0.1.0";
  }
}

function resolveBuildInfo(isTest: boolean): BuildInfo {
  const repoRoot = path.resolve(__dirname, "..");
  const webPkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "package.json"), "utf8")) as {
    version?: string;
  };
  const appVersion = webPkg.version ?? "0.1.0";
  const engineVersion = readCargoVersion(path.resolve(repoRoot, "Cargo.toml"));
  if (isTest) {
    return {
      appVersion,
      engineVersion,
      commit: "0000000",
      shortCommit: "0000000",
      commitDate: "2026-01-01T00:00:00.000Z",
      buildTime: "2026-01-01T00:00:00.000Z",
      dirty: false,
      repoUrl: "https://github.com/m-murphy/twain",
    };
  }
  const commit = process.env.GITHUB_SHA || safeGit("git rev-parse HEAD", repoRoot) || "unknown";
  const shortCommit = commit === "unknown" ? "dev" : commit.slice(0, 7);
  const commitDate = safeGit("git log -1 --format=%cI", repoRoot) || new Date().toISOString();
  const dirty =
    !process.env.CI &&
    safeGit("git status --porcelain -- src wasm web panel Cargo.toml Cargo.lock", repoRoot).length > 0;

  return {
    appVersion,
    engineVersion,
    commit,
    shortCommit,
    commitDate,
    buildTime: new Date().toISOString(),
    dirty,
    repoUrl: "https://github.com/m-murphy/twain",
  };
}

function twainVersionPlugin(info: BuildInfo): Plugin {
  const payload = `${JSON.stringify(info, null, 2)}\n`;
  return {
    name: "twain-version-manifest",
    configureServer(server) {
      server.middlewares.use("/version.json", (_req, res) => {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.end(payload);
      });
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "version.json",
        source: payload,
      });
    },
  };
}

const ISOLATED_TESTS = [
  "test/runnerLifecycle.test.ts",
  "test/runnerResistancePolicy.test.ts",
];

export default defineConfig(({ mode }) => {
  const isTest = mode === "test";
  const buildInfo = resolveBuildInfo(isTest);
  const env = isTest ? {} : loadEnv(mode, __dirname, "VITE_");
  return {
    // Keep local developer `.env.local` files from leaking into unit tests.
    ...(isTest ? { envDir: path.resolve(__dirname, "test") } : {}),
    define: {
      __TWAIN_BUILD__: JSON.stringify(buildInfo),
    },
    plugins: [
      react(),
      twainVersionPlugin(buildInfo),
      twainCspPlugin({
        extraConnectOrigins: env.VITE_EXTRA_CONNECT_ORIGINS,
        analyticsUrl: env.VITE_ANALYTICS_URL,
        sraProxyUrl: env.VITE_SRA_PROXY_URL,
      }),
      ...(!isTest
        ? [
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
              workbox: workboxOptions,
            }),
          ]
        : []),
    ],
    test: {
      projects: [
        {
          extends: true,
          test: {
            name: "unit",
            pool: "threads",
            isolate: false,
            include: ["**/*.test.ts"],
            exclude: ["**/node_modules/**", "**/dist/**", ...ISOLATED_TESTS],
          },
        },
        {
          extends: true,
          test: {
            name: "isolated",
            pool: "threads",
            isolate: true,
            include: ISOLATED_TESTS,
          },
        },
      ],
    },
    resolve: {
      alias: {
        "@twain-wasm": path.resolve(__dirname, "../ts/wasm/twain_wasm.js"),
      },
    },
    worker: {
      format: "es",
    },
    server: {
      host: "127.0.0.1",
      fs: {
        allow: [path.resolve(__dirname, "..")],
      },
    },
    preview: {
      host: "127.0.0.1",
    },
    build: {
      target: "es2022",
      sourcemap: false,
    },
  };
});
