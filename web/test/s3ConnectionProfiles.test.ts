import { describe, expect, it } from "vitest";
import {
  connectionIdFor,
  createConnectionProfileStore,
  describeConnection,
  PROFILES_STORAGE_KEY,
} from "../src/lib/s3/connectionProfiles";
import type { S3Connection } from "../src/lib/s3/providers";
import { memoryStorage } from "./fixtures/memoryStorage";

const MINIO: S3Connection = { provider: "minio", bucket: "seq-runs", endpoint: "https://minio.lab.example:9000", region: "us-east-1" };
const AWS: S3Connection = { provider: "aws", bucket: "lab-deliveries", region: "eu-west-1" };

describe("connectionIdFor", () => {
  it("is stable for the same connection and differs between buckets", () => {
    expect(connectionIdFor(MINIO)).toBe(connectionIdFor({ ...MINIO }));
    expect(connectionIdFor(MINIO)).toMatch(/^s3c_[0-9a-f]{8,}$/);
    expect(connectionIdFor(MINIO)).not.toBe(connectionIdFor({ ...MINIO, bucket: "other" }));
  });

  it("ignores fields the provider does not use and surrounding whitespace", () => {
    expect(connectionIdFor({ provider: "gcs", bucket: "b1", region: "eu" })).toBe(connectionIdFor({ provider: "gcs", bucket: "b1" }));
    expect(connectionIdFor({ ...MINIO, endpoint: " https://minio.lab.example:9000/ " })).toBe(connectionIdFor(MINIO));
  });
});

describe("describeConnection", () => {
  it("reports endpoint host and addressing per provider", () => {
    expect(describeConnection(AWS)).toEqual({ endpointHost: "s3.eu-west-1.amazonaws.com", addressing: "virtual", region: "eu-west-1" });
    expect(describeConnection({ ...AWS, bucket: "dotted.bucket" }).addressing).toBe("path");
    expect(describeConnection(MINIO)).toEqual({ endpointHost: "minio.lab.example:9000", addressing: "path", region: "us-east-1" });
    expect(describeConnection({ provider: "r2", bucket: "bk1", accountId: "abc123" })).toEqual({
      endpointHost: "abc123.r2.cloudflarestorage.com",
      addressing: "path",
      region: "auto",
    });
  });
});

describe("connection profile store", () => {
  it("saves and restores the non-secret profile, most recent first", () => {
    const storage = memoryStorage();
    let t = 1000;
    const store = createConnectionProfileStore({ storage: () => storage, now: () => t });
    store.save(MINIO);
    t = 2000;
    const aws = store.save(AWS, { lastPrefix: "runs/2026-11/" });
    expect(aws).toMatchObject({ id: connectionIdFor(AWS), connection: AWS, addressing: "virtual", lastPrefix: "runs/2026-11/" });

    const reopened = createConnectionProfileStore({ storage: () => storage });
    expect(reopened.list().map((p) => p.connection.bucket)).toEqual(["lab-deliveries", "seq-runs"]);
    expect(reopened.lastUsed()?.id).toBe(aws.id);
  });

  it("updates the last prefix without losing the connection", () => {
    const storage = memoryStorage();
    const store = createConnectionProfileStore({ storage: () => storage });
    const p = store.save(MINIO);
    store.setLastPrefix(p.id, "plate-7/");
    expect(createConnectionProfileStore({ storage: () => storage }).get(p.id)).toMatchObject({ connection: MINIO, lastPrefix: "plate-7/" });
  });

  it("persists only whitelisted connection fields", () => {
    const storage = memoryStorage();
    const store = createConnectionProfileStore({ storage: () => storage });
    const leaky = { ...MINIO, secretAccessKey: "SECRET", accessKeyId: "AKIA", sessionToken: "TOKEN" } as S3Connection;
    store.save(leaky);
    const raw = storage.dump()[PROFILES_STORAGE_KEY]!;
    expect(raw).not.toMatch(/SECRET|AKIA|TOKEN/);
  });

  it("drops corrupt or secret-bearing entries on load", () => {
    const storage = memoryStorage();
    storage.setItem(
      PROFILES_STORAGE_KEY,
      JSON.stringify([
        { id: "x", connection: { provider: "nope", bucket: "b" } },
        { connection: { ...MINIO, endpoint: "https://minio.lab.example:9000/?X-Amz-Signature=abc" }, lastPrefix: "", updatedAt: 1 },
        { connection: MINIO, lastPrefix: "ok/", updatedAt: 2 },
      ])
    );
    const store = createConnectionProfileStore({ storage: () => storage });
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0]).toMatchObject({ lastPrefix: "ok/", id: connectionIdFor(MINIO) });
  });

  it("removes a profile and works without storage", () => {
    const storage = memoryStorage();
    const store = createConnectionProfileStore({ storage: () => storage });
    const p = store.save(MINIO);
    store.remove(p.id);
    expect(store.list()).toEqual([]);

    const none = createConnectionProfileStore({
      storage: () => {
        throw new Error("SecurityError");
      },
    });
    expect(none.save(AWS).id).toBe(connectionIdFor(AWS));
    expect(none.list()).toEqual([]);
  });
});
