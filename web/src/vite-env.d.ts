/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ImportMetaEnv {
  readonly VITE_ANALYTICS_URL?: string;
  readonly VITE_EXTRA_CONNECT_ORIGINS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

interface TwainBuildInfo {
  appVersion: string;
  engineVersion: string;
  commit: string;
  shortCommit: string;
  commitDate: string;
  buildTime: string;
  dirty: boolean;
  repoUrl: string;
}

declare const __TWAIN_BUILD__: TwainBuildInfo;

declare module "virtual:twain-csp" {
  /** The deployed CSP `connect-src` sources (registry plus `VITE_EXTRA_CONNECT_ORIGINS`). */
  export const connectSrc: readonly string[];
}
