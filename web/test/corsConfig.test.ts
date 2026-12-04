import { describe, expect, it } from "vitest";
import { corsProviderFor, generateCorsConfig, type CorsProvider } from "../src/lib/cloud/corsConfig";

const origin = "https://twain.eppi.center";

function render(provider: CorsProvider, access: "read-only" | "read-write") {
  const c = generateCorsConfig({ provider, origin, access, bucket: "my-bucket" });
  return c.snippets.map((s) => `## ${s.label}${s.fileName ? ` (${s.fileName})` : ""}\n${s.text}`).join("\n\n");
}

describe("generateCorsConfig snapshots", () => {
  for (const provider of ["aws", "minio", "r2", "gcs"] as const) {
    for (const access of ["read-only", "read-write"] as const) {
      it(`${provider} ${access}`, () => {
        expect(render(provider, access)).toMatchSnapshot();
      });
    }
  }
});

describe("generateCorsConfig rules", () => {
  it("read-only allows exactly GET/HEAD from the twain origin with Range, exposing Content-Range/Length/ETag", () => {
    const rules = JSON.parse(generateCorsConfig({ provider: "aws", origin }).snippets[0]!.text) as {
      CORSRules: Array<Record<string, string[] | number>>;
    };
    expect(rules.CORSRules).toEqual([
      {
        AllowedOrigins: [origin],
        AllowedMethods: ["GET", "HEAD"],
        AllowedHeaders: ["Range"],
        ExposeHeaders: ["Content-Range", "Content-Length", "ETag"],
        MaxAgeSeconds: 3600,
      },
    ]);
  });

  it("read-write adds PUT plus Content-Type/x-amz-* without widening origins", () => {
    const rule = (JSON.parse(generateCorsConfig({ provider: "aws", origin, access: "read-write" }).snippets[0]!.text) as {
      CORSRules: Array<{ AllowedMethods: string[]; AllowedHeaders: string[]; AllowedOrigins: string[] }>;
    }).CORSRules[0]!;
    expect(rule.AllowedMethods).toEqual(["GET", "HEAD", "PUT"]);
    expect(rule.AllowedHeaders).toEqual(["Range", "Content-Type", "x-amz-*"]);
    expect(rule.AllowedOrigins).toEqual([origin]);
  });

  it("read-write R2 and GCS (no header wildcards) allow Content-Type and the x-amz-* headers S3 clients send", () => {
    const amz = ["x-amz-content-sha256", "x-amz-date", "x-amz-security-token", "x-amz-user-agent"];
    const r2 = (JSON.parse(generateCorsConfig({ provider: "r2", origin, access: "read-write" }).snippets[0]!.text) as Array<{ AllowedHeaders: string[] }>)[0]!;
    expect(r2.AllowedHeaders).toEqual(["Range", "Content-Type", ...amz]);
    const gcs = (JSON.parse(generateCorsConfig({ provider: "gcs", origin, access: "read-write" }).snippets[0]!.text) as Array<{ responseHeader: string[] }>)[0]!;
    expect(gcs.responseHeader).toEqual(expect.arrayContaining(["Content-Type", ...amz]));
    expect(gcs.responseHeader.some((h) => h.includes("*"))).toBe(false);
  });

  it("GCS uses the gcloud cors.json shape", () => {
    const gcs = JSON.parse(generateCorsConfig({ provider: "gcs", origin }).snippets[0]!.text);
    expect(gcs).toEqual([
      { origin: [origin], method: ["GET", "HEAD"], responseHeader: ["Range", "Content-Range", "Content-Length", "ETag"], maxAgeSeconds: 3600 },
    ]);
  });

  it("strips any path from the origin and uses a placeholder bucket when none is given", () => {
    const c = generateCorsConfig({ provider: "aws", origin: "https://twain.eppi.center/app/#x" });
    expect(c.origin).toBe("https://twain.eppi.center");
    expect(c.snippets.map((s) => s.text).join("\n")).toContain("YOUR-BUCKET");
  });
});

describe("corsProviderFor", () => {
  it("maps storage providers to the CORS dialect to show", () => {
    expect(corsProviderFor("aws")).toBe("aws");
    expect(corsProviderFor("cloudfront")).toBe("aws");
    expect(corsProviderFor("r2")).toBe("r2");
    expect(corsProviderFor("gcs")).toBe("gcs");
    expect(corsProviderFor("custom")).toBe("minio");
  });
});
