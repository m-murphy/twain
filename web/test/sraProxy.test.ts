import { afterEach, describe, expect, it, vi } from "vitest";
import { sraProxyBaseUrl, sraProxyRunUrl } from "../src/lib/sraProxy";

describe("SRA proxy runtime config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is null when VITE_SRA_PROXY_URL is unset (the default build)", () => {
    expect(sraProxyBaseUrl()).toBeNull();
    expect(sraProxyBaseUrl("")).toBeNull();
  });

  it("reads VITE_SRA_PROXY_URL and returns its base URL without a trailing slash", () => {
    vi.stubEnv("VITE_SRA_PROXY_URL", "https://sra-proxy.example.workers.dev/");
    expect(sraProxyBaseUrl()).toBe("https://sra-proxy.example.workers.dev");
    expect(sraProxyBaseUrl("https://proxy.example.org/twain/")).toBe("https://proxy.example.org/twain");
  });

  it("treats an invalid value as unconfigured rather than throwing at runtime", () => {
    expect(sraProxyBaseUrl("http://sra-proxy.example.com")).toBeNull();
  });

  it("builds the proxy URL for a run", () => {
    expect(sraProxyRunUrl("https://sra-proxy.example.workers.dev", "SRR11867614")).toBe(
      "https://sra-proxy.example.workers.dev/sra/SRR11867614",
    );
  });
});
