import { describe, expect, it } from "vitest";
import {
  connectionIdFor,
  createConnectionProfileStore,
  describeConnection,
  PROFILES_STORAGE_KEY,
} from "../src/lib/s3/connectionProfiles";
import { createS3CredentialSession, CREDENTIAL_SESSION_KEY, type S3CredentialSessionDeps } from "../src/lib/s3/credentialSession";
import type { S3Connection } from "../src/lib/s3/providers";
import { fakeS3Fetch } from "./fixtures/fakeS3";
import { memoryStorage } from "./fixtures/memoryStorage";

const MINIO: S3Connection = { provider: "minio", bucket: "seq-runs", endpoint: "https://minio.lab.example:9000" };
const CREDS = { accessKeyId: "AKIDEXAMPLE0001", secretAccessKey: "s3cr3t/SECRET+value", sessionToken: "SESSIONtoken==" };
const T0 = Date.UTC(2026, 11, 3, 10, 0, 0);
const HOUR = 3_600_000;

function setup(over: Partial<S3CredentialSessionDeps> = {}) {
  const session = memoryStorage();
  const { fetch, requests } = fakeS3Fetch([], { status: 200 });
  let now = T0;
  const deps: S3CredentialSessionDeps = {
    sessionStorage: () => session,
    fetch: () => fetch,
    now: () => now,
    isOriginAllowed: () => true,
    ...over,
  };
  return { store: createS3CredentialSession(deps), deps, session, requests, setNow: (t: number) => (now = t) };
}

describe("S3 credential session", () => {
  it("keeps credentials in memory only by default, keyed by connectionId", () => {
    const { store, session } = setup();
    const info = store.connect({ connection: MINIO, credentials: CREDS });
    expect(info.connectionId).toBe(connectionIdFor(MINIO));
    expect(store.getCredentials(info.connectionId)).toEqual(CREDS);
    expect(session.length).toBe(0);
  });

  it("exposes non-secret info without the keys", () => {
    const { store } = setup();
    const { connectionId } = store.connect({ connection: MINIO, credentials: CREDS, expiresAt: T0 + 5 * HOUR });
    const info = store.get(connectionId);
    expect(info).toMatchObject({ connectionId, connection: MINIO, expiresAt: T0 + 5 * HOUR, remember: false, hasSessionToken: true });
    expect(JSON.stringify(info)).not.toMatch(/AKIDEXAMPLE|s3cr3t|SESSIONtoken/);
    expect(JSON.stringify(store.list())).not.toMatch(/AKIDEXAMPLE|s3cr3t|SESSIONtoken/);
  });

  it("remembers credentials for the tab only when asked, and restores them after a reload", () => {
    const { store, session, deps } = setup();
    const { connectionId } = store.connect({ connection: MINIO, credentials: CREDS, remember: true });
    expect(session.getItem(CREDENTIAL_SESSION_KEY)).toContain("seq-runs");

    const reloaded = createS3CredentialSession(deps);
    expect(reloaded.getCredentials(connectionId)).toEqual(CREDS);
    expect(reloaded.get(connectionId)?.remember).toBe(true);
  });

  it("forgets a remembered entry when reconnecting without remember", () => {
    const { store, session } = setup();
    store.connect({ connection: MINIO, credentials: CREDS, remember: true });
    store.connect({ connection: MINIO, credentials: CREDS, remember: false });
    expect(session.getItem(CREDENTIAL_SESSION_KEY) ?? "").not.toMatch(/AKIDEXAMPLE|s3cr3t/);
  });

  it("disconnect wipes memory and sessionStorage", () => {
    const { store, session, deps } = setup();
    const a = store.connect({ connection: MINIO, credentials: CREDS, remember: true });
    store.disconnect(a.connectionId);
    expect(store.getCredentials(a.connectionId)).toBeUndefined();
    expect(store.getClient(a.connectionId)).toBeUndefined();
    expect(session.getItem(CREDENTIAL_SESSION_KEY) ?? "").not.toMatch(/AKIDEXAMPLE|s3cr3t/);
    expect(createS3CredentialSession(deps).getCredentials(a.connectionId)).toBeUndefined();
  });

  it("disconnectAll wipes every connection", () => {
    const { store, session } = setup();
    store.connect({ connection: MINIO, credentials: CREDS, remember: true });
    store.connect({ connection: { ...MINIO, bucket: "other-bucket" }, credentials: CREDS });
    store.disconnectAll();
    expect(store.list()).toEqual([]);
    expect(session.getItem(CREDENTIAL_SESSION_KEY)).toBeNull();
  });

  it("never writes to localStorage", () => {
    const local = memoryStorage();
    const g = globalThis as { localStorage?: Storage };
    const prev = g.localStorage;
    g.localStorage = local;
    try {
      const { store } = setup();
      store.connect({ connection: MINIO, credentials: CREDS, remember: true });
      expect(local.length).toBe(0);
    } finally {
      g.localStorage = prev;
    }
  });

  it("ignores a corrupt sessionStorage entry", () => {
    const { session, deps } = setup();
    session.setItem(CREDENTIAL_SESSION_KEY, "{not json");
    expect(createS3CredentialSession(deps).list()).toEqual([]);
    session.setItem(CREDENTIAL_SESSION_KEY, JSON.stringify({ v: 1, entries: { x: { connection: MINIO, credentials: { accessKeyId: 1 } } } }));
    expect(createS3CredentialSession(deps).list()).toEqual([]);
    const bogus = { connection: { ...MINIO, provider: "ftp" }, credentials: CREDS };
    session.setItem(CREDENTIAL_SESSION_KEY, JSON.stringify({ v: 1, entries: { x: bogus } }));
    expect(createS3CredentialSession(deps).list()).toEqual([]);
  });

  it("rejects an invalid connection or missing keys without echoing secrets", () => {
    const { store } = setup();
    expect(() => store.connect({ connection: { ...MINIO, endpoint: "http://minio.local" }, credentials: CREDS })).toThrow(/https/);
    let message = "";
    try {
      store.connect({ connection: MINIO, credentials: { accessKeyId: "AKIDEXAMPLE0001", secretAccessKey: " " } });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/secret access key/i);
    expect(message).not.toContain("AKIDEXAMPLE0001");
  });

  it("reports expiry status from the user-entered expiry", () => {
    const { store, setNow } = setup();
    const { connectionId } = store.connect({ connection: MINIO, credentials: CREDS, expiresAt: T0 + 3 * HOUR });
    expect(store.status(connectionId).state).toBe("connected");
    setNow(T0 + 2.5 * HOUR);
    expect(store.status(connectionId)).toMatchObject({ state: "expiring-soon", expiresAt: T0 + 3 * HOUR });
    setNow(T0 + 3 * HOUR + 1);
    expect(store.status(connectionId).state).toBe("expired");
    expect(store.status("s3c_unknown").state).toBe("disconnected");
  });

  it("marks a connection as needing reconnect until fresh keys arrive", () => {
    const { store } = setup();
    const { connectionId } = store.connect({ connection: MINIO, credentials: CREDS });
    store.markNeedsReconnect(connectionId, "rejected");
    expect(store.status(connectionId)).toMatchObject({ state: "needs-reconnect", reason: "rejected" });
    store.connect({ connection: MINIO, credentials: { ...CREDS, secretAccessKey: "fresh" } });
    expect(store.status(connectionId).state).toBe("connected");
  });

  it("hands out one cached client per connection, replaced on reconnect", async () => {
    const { store, requests } = setup();
    const { connectionId } = store.connect({ connection: MINIO, credentials: CREDS });
    const client = store.getClient(connectionId)!;
    expect(store.getClient(connectionId)).toBe(client);
    await client.headBucket();
    expect(requests[0]!.url.href).toMatch(/^https:\/\/minio\.lab\.example:9000\/seq-runs\?/);
    store.connect({ connection: MINIO, credentials: CREDS });
    expect(store.getClient(connectionId)).not.toBe(client);
  });

  it("notifies subscribers on change", () => {
    const { store } = setup();
    let calls = 0;
    const off = store.subscribe(() => calls++);
    const { connectionId } = store.connect({ connection: MINIO, credentials: CREDS });
    store.markNeedsReconnect(connectionId, "expired");
    store.disconnect(connectionId);
    off();
    store.connect({ connection: MINIO, credentials: CREDS });
    expect(calls).toBe(3);
  });
});

const PROFILE_MINIO: S3Connection = { ...MINIO, region: "us-east-1" };
const PROFILE_AWS: S3Connection = { provider: "aws", bucket: "lab-deliveries", region: "eu-west-1" };

describe("connectionIdFor", () => {
  it("is stable for the same connection and differs between buckets", () => {
    expect(connectionIdFor(PROFILE_MINIO)).toBe(connectionIdFor({ ...PROFILE_MINIO }));
    expect(connectionIdFor(PROFILE_MINIO)).toMatch(/^s3c_[0-9a-f]{8,}$/);
    expect(connectionIdFor(PROFILE_MINIO)).not.toBe(connectionIdFor({ ...PROFILE_MINIO, bucket: "other" }));
  });

  it("ignores fields the provider does not use and surrounding whitespace", () => {
    expect(connectionIdFor({ provider: "gcs", bucket: "b1", region: "eu" })).toBe(connectionIdFor({ provider: "gcs", bucket: "b1" }));
    expect(connectionIdFor({ ...PROFILE_MINIO, endpoint: " https://minio.lab.example:9000/ " })).toBe(connectionIdFor(PROFILE_MINIO));
  });
});

describe("describeConnection", () => {
  it("reports endpoint host and addressing per provider", () => {
    expect(describeConnection(PROFILE_AWS)).toEqual({ endpointHost: "s3.eu-west-1.amazonaws.com", addressing: "virtual", region: "eu-west-1" });
    expect(describeConnection({ ...PROFILE_AWS, bucket: "dotted.bucket" }).addressing).toBe("path");
    expect(describeConnection(PROFILE_MINIO)).toEqual({ endpointHost: "minio.lab.example:9000", addressing: "path", region: "us-east-1" });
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
    store.save(PROFILE_MINIO);
    t = 2000;
    const aws = store.save(PROFILE_AWS, { lastPrefix: "runs/2026-11/" });
    expect(aws).toMatchObject({ id: connectionIdFor(PROFILE_AWS), connection: PROFILE_AWS, addressing: "virtual", lastPrefix: "runs/2026-11/" });

    const reopened = createConnectionProfileStore({ storage: () => storage });
    expect(reopened.list().map((p) => p.connection.bucket)).toEqual(["lab-deliveries", "seq-runs"]);
    expect(reopened.lastUsed()?.id).toBe(aws.id);
  });

  it("updates the last prefix without losing the connection", () => {
    const storage = memoryStorage();
    const store = createConnectionProfileStore({ storage: () => storage });
    const p = store.save(PROFILE_MINIO);
    store.setLastPrefix(p.id, "plate-7/");
    expect(createConnectionProfileStore({ storage: () => storage }).get(p.id)).toMatchObject({ connection: PROFILE_MINIO, lastPrefix: "plate-7/" });
  });

  it("persists only whitelisted connection fields", () => {
    const storage = memoryStorage();
    const store = createConnectionProfileStore({ storage: () => storage });
    const leaky = { ...PROFILE_MINIO, secretAccessKey: "SECRET", accessKeyId: "AKIA", sessionToken: "TOKEN" } as S3Connection;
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
        { connection: { ...PROFILE_MINIO, endpoint: "https://minio.lab.example:9000/?X-Amz-Signature=abc" }, lastPrefix: "", updatedAt: 1 },
        { connection: PROFILE_MINIO, lastPrefix: "ok/", updatedAt: 2 },
      ])
    );
    const store = createConnectionProfileStore({ storage: () => storage });
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0]).toMatchObject({ lastPrefix: "ok/", id: connectionIdFor(PROFILE_MINIO) });
  });

  it("removes a profile and works without storage", () => {
    const storage = memoryStorage();
    const store = createConnectionProfileStore({ storage: () => storage });
    const p = store.save(PROFILE_MINIO);
    store.remove(p.id);
    expect(store.list()).toEqual([]);

    const none = createConnectionProfileStore({
      storage: () => {
        throw new Error("SecurityError");
      },
    });
    expect(none.save(PROFILE_AWS).id).toBe(connectionIdFor(PROFILE_AWS));
    expect(none.list()).toEqual([]);
  });
});
