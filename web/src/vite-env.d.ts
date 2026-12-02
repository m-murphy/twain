/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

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
