import { describe, expect, it } from "vitest";
import {
  BUILD_INFO,
  commitUrl,
  compareUrl,
  formatBuildTag,
  isRemoteBuildNewer,
  type BuildInfo,
} from "../src/lib/version";

const base: BuildInfo = {
  appVersion: "0.1.0",
  engineVersion: "0.1.0",
  commit: "1330b50abcdef1234567890abcdef1234567890a",
  shortCommit: "1330b50",
  commitDate: "2026-12-01T20:09:32-08:00",
  buildTime: "2026-12-02T04:10:00.000Z",
  dirty: false,
  repoUrl: "https://github.com/m-murphy/twain",
};

describe("version helpers", () => {
  it("injects BUILD_INFO at Vite build/test time", () => {
    expect(BUILD_INFO.appVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(BUILD_INFO.engineVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(BUILD_INFO.shortCommit.length).toBeGreaterThan(0);
  });

  it("detects newer commits and rebuilds without false positives on older remotes", () => {
    expect(isRemoteBuildNewer(base, { ...base })).toBe(false);

    const newerCommit: BuildInfo = {
      ...base,
      commit: "9999999abcdef1234567890abcdef1234567890b",
      shortCommit: "9999999",
      buildTime: "2026-12-02T05:00:00.000Z",
    };
    expect(isRemoteBuildNewer(base, newerCommit)).toBe(true);

    // Strictly older remote deploy should not flag a newer local build as outdated
    const olderRemote: BuildInfo = {
      ...base,
      commit: "d6e6e79abcdef1234567890abcdef1234567890c",
      shortCommit: "d6e6e79",
      buildTime: "2026-12-01T00:00:00.000Z",
    };
    expect(isRemoteBuildNewer(base, olderRemote)).toBe(false);

    // Same commit rebuilt later (e.g. workflow_dispatch / WASM rebuild)
    const rebuilt: BuildInfo = {
      ...base,
      buildTime: "2026-12-02T06:00:00.000Z",
    };
    expect(isRemoteBuildNewer(base, rebuilt)).toBe(true);
  });

  it("formats build tags and GitHub links", () => {
    expect(formatBuildTag(base)).toBe("v0.1.0 · 1330b50");
    expect(formatBuildTag({ ...base, dirty: true })).toBe("v0.1.0 · 1330b50*");
    expect(commitUrl(base)).toBe(
      "https://github.com/m-murphy/twain/commit/1330b50abcdef1234567890abcdef1234567890a"
    );
    expect(
      compareUrl(base, {
        ...base,
        commit: "abcdef0123456789abcdef0123456789abcdef01",
        shortCommit: "abcdef0",
      })
    ).toBe("https://github.com/m-murphy/twain/compare/1330b50...abcdef0");
  });
});
