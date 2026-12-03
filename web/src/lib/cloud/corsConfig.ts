/**
 * CORS configuration generator. Pure and UI-free: emits a copy-paste bucket CORS configuration that
 * allows exactly the twain origin, for AWS S3, MinIO, Cloudflare R2 and Google Cloud Storage.
 *
 * `access: "read-only"` (import) allows GET/HEAD with `Range` and exposes the size headers the link
 * check reads. `access: "read-write"` (export) adds PUT and the upload headers. Import never asks
 * for PUT.
 */
import type { StorageProvider } from "./presignedUrl";

/** Every provider the CORS panel offers, in display order. */
export const CORS_PROVIDERS = ["aws", "minio", "r2", "gcs"] as const;
export type CorsProvider = (typeof CORS_PROVIDERS)[number];
export type CorsAccess = "read-only" | "read-write";

export interface CorsConfigSnippet {
  label: string;
  /** Suggested file name for configs that are saved before applying. */
  fileName?: string;
  language: "json" | "shell";
  text: string;
}

export interface CorsConfig {
  provider: CorsProvider;
  access: CorsAccess;
  origin: string;
  /** Where to apply it, one sentence. */
  instructions: string;
  snippets: CorsConfigSnippet[];
}

export interface CorsConfigOptions {
  provider: CorsProvider;
  /** The twain page origin (`window.location.origin`). Any path is dropped. */
  origin: string;
  access?: CorsAccess;
  /** Bucket name for the CLI commands; a placeholder when omitted. */
  bucket?: string;
}

export const CORS_PROVIDER_LABELS: Readonly<Record<CorsProvider, string>> = {
  aws: "AWS S3",
  minio: "MinIO / S3-compatible",
  r2: "Cloudflare R2",
  gcs: "Google Cloud Storage",
};

const MAX_AGE_SECONDS = 3600;

interface CorsRule {
  methods: string[];
  allowedHeaders: string[];
  exposeHeaders: string[];
}

/**
 * The `x-amz-*` request headers an S3 client may send, spelled out for dialects whose allowed-header
 * lists take no wildcards (R2, and GCS `responseHeader`).
 */
const AMZ_REQUEST_HEADERS = ["x-amz-content-sha256", "x-amz-date", "x-amz-security-token", "x-amz-user-agent"];

function ruleFor(access: CorsAccess, wildcardHeaders: boolean): CorsRule {
  if (access === "read-only") {
    return { methods: ["GET", "HEAD"], allowedHeaders: ["Range"], exposeHeaders: ["Content-Range", "Content-Length", "ETag"] };
  }
  return {
    methods: ["GET", "HEAD", "PUT"],
    allowedHeaders: ["Range", "Content-Type", ...(wildcardHeaders ? ["x-amz-*"] : AMZ_REQUEST_HEADERS)],
    exposeHeaders: ["Content-Range", "Content-Length", "ETag"],
  };
}

function normaliseOrigin(origin: string): string {
  try {
    return new URL(origin).origin;
  } catch {
    return origin.replace(/\/.*$/s, "");
  }
}

function s3Rules(origin: string, rule: CorsRule) {
  return [
    {
      AllowedOrigins: [origin],
      AllowedMethods: rule.methods,
      AllowedHeaders: rule.allowedHeaders,
      ExposeHeaders: rule.exposeHeaders,
      MaxAgeSeconds: MAX_AGE_SECONDS,
    },
  ];
}

const json = (value: unknown) => JSON.stringify(value, null, 2);

export function generateCorsConfig(opts: CorsConfigOptions): CorsConfig {
  const access = opts.access ?? "read-only";
  const origin = normaliseOrigin(opts.origin);
  const bucket = opts.bucket || "YOUR-BUCKET";
  const base = { provider: opts.provider, access, origin };

  switch (opts.provider) {
    case "aws":
      return {
        ...base,
        instructions:
          "Save the JSON as cors.json and apply it with the AWS CLI, or paste the CORSRules array into S3 console → bucket → Permissions → CORS.",
        snippets: [
          { label: "S3 CORS configuration", fileName: "cors.json", language: "json", text: json({ CORSRules: s3Rules(origin, ruleFor(access, true)) }) },
          {
            label: "Apply with the AWS CLI",
            language: "shell",
            text: `aws s3api put-bucket-cors --bucket ${bucket} --cors-configuration file://cors.json`,
          },
        ],
      };
    case "minio":
      return {
        ...base,
        instructions:
          "Apply the S3 CORS JSON with any S3 CLI pointed at your endpoint. Older MinIO releases ignore bucket CORS; set the server-wide allowed origin with mc instead.",
        snippets: [
          { label: "S3 CORS configuration", fileName: "cors.json", language: "json", text: json({ CORSRules: s3Rules(origin, ruleFor(access, true)) }) },
          {
            label: "Apply with the AWS CLI",
            language: "shell",
            text: `aws s3api put-bucket-cors --endpoint-url https://YOUR-MINIO-HOST --bucket ${bucket} --cors-configuration file://cors.json`,
          },
          {
            label: "Or allow the origin server-wide with mc",
            language: "shell",
            text: `mc admin config set ALIAS api cors_allow_origin="${origin}"\nmc admin service restart ALIAS`,
          },
        ],
      };
    case "r2":
      return {
        ...base,
        instructions: "Paste the JSON into Cloudflare dashboard → R2 → bucket → Settings → CORS Policy.",
        snippets: [{ label: "R2 CORS policy", fileName: "r2-cors.json", language: "json", text: json(s3Rules(origin, ruleFor(access, false))) }],
      };
    case "gcs": {
      const rule = ruleFor(access, false);
      // GCS uses responseHeader both for allowed request headers and exposed response headers.
      const responseHeader = [...new Set([...rule.allowedHeaders, ...rule.exposeHeaders])];
      return {
        ...base,
        instructions: "Save the JSON as cors.json and apply it with gcloud.",
        snippets: [
          {
            label: "GCS cors.json",
            fileName: "cors.json",
            language: "json",
            text: json([{ origin: [origin], method: rule.methods, responseHeader, maxAgeSeconds: MAX_AGE_SECONDS }]),
          },
          { label: "Apply with gcloud", language: "shell", text: `gcloud storage buckets update gs://${bucket} --cors-file=cors.json` },
        ],
      };
    }
  }
}

/** The CORS dialect to show for a storage host. CloudFront serves from an S3 origin; unknown hosts are treated as MinIO/S3-compatible. */
export function corsProviderFor(storage: StorageProvider): CorsProvider {
  switch (storage) {
    case "aws":
    case "cloudfront":
      return "aws";
    case "r2":
      return "r2";
    case "gcs":
      return "gcs";
    case "custom":
      return "minio";
  }
}
