/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ImportMetaEnv {
  readonly VITE_ANALYTICS_URL?: string;
  readonly VITE_EXTRA_CONNECT_ORIGINS?: string;
  /** Base URL of the `sra-odp-proxy` Worker. Unset means no AWS Open Data fast path. */
  readonly VITE_SRA_PROXY_URL?: string;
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

interface ImportMetaEnv {
  /** Google OAuth client id. Google features are hidden unless all three `VITE_GOOGLE_*` are set. */
  readonly VITE_GOOGLE_CLIENT_ID?: string;
  /** Google browser API key (HTTP-referrer-restricted), used only by the Picker. */
  readonly VITE_GOOGLE_API_KEY?: string;
  /** Google Cloud project number (Picker `appId`). */
  readonly VITE_GOOGLE_PROJECT_NUMBER?: string;
}

declare module "virtual:twain-csp" {
  /** The deployed CSP `connect-src` sources (registry plus `VITE_EXTRA_CONNECT_ORIGINS` and the analytics and SRA proxy origins). */
  export const connectSrc: readonly string[];
}
