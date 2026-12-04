import { describe, expect, it } from "vitest";
import { buildInputSources, inputSourcesProvenanceJson } from "../src/lib/inputSources";
import { CredentialError, type FetchPlan } from "../src/lib/remote/fetchPlan";
import { RemoteFetchError } from "../src/lib/remote/fetchPipeline";
import { buildResolverRegistry } from "../src/lib/remote/resolverRegistry";
import { createS3Reconnect, createS3Resolver } from "../src/lib/remote/resolvers/s3";
import type { S3ConnectionProfile } from "../src/lib/s3/connectionProfiles";
import { createS3CredentialSession } from "../src/lib/s3/credentialSession";
import type { S3Connection } from "../src/lib/s3/providers";
import { buildS3StagePairs, planS3Selection, s3Descriptor } from "../src/lib/s3/selection";
import { matchStagePayload } from "../src/sources/staging";
import type { S3RemoteFastq } from "../src/types";
import { errorXml, fakeS3Fetch, listXml, type S3Reply } from "./fixtures/fakeS3";
import { memoryStorage } from "./fixtures/memoryStorage";

const MINIO: S3Connection = { provider: "minio", bucket: "seq-runs", endpoint: "https://minio.lab.example:9000" };
const CREDS = { accessKeyId: "AKIDEXAMPLE0001", secretAccessKey: "s3cr3tSECRETvalue", sessionToken: "SESSIONtoken" };
const T0 = Date.UTC(2026, 11, 3, 10, 0, 0);
const KEY = "deliveries/plate-a/S1_R1.fastq.gz";

function setup(replies: S3Reply[] = [], opts: { expiresAt?: number; connect?: boolean } = {}) {
  let now = T0;
  const { fetch, requests } = fakeS3Fetch(replies, { status: 200, body: listXml([{ key: KEY, size: 1234 }]) });
  const session = createS3CredentialSession({
    sessionStorage: () => memoryStorage(),
    fetch: () => fetch,
    now: () => now,
    isOriginAllowed: () => true,
  });
  const connectionId =
    opts.connect === false
      ? "s3c_missing"
      : session.connect({ connection: MINIO, credentials: CREDS, expiresAt: opts.expiresAt }).connectionId;
  const resolver = createS3Resolver({ session });
  const d = s3Descriptor({ connectionId, connection: MINIO, prefix: "deliveries/plate-a/" }, { key: KEY, size: 1234 });
  return { resolver, session, d, connectionId, requests, setNow: (t: number) => (now = t) };
}

async function failure(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e
  );
}

describe("s3 resolver", () => {
  it("checks the object, then hands the worker a 15-minute presigned GET and nothing secret besides it", async () => {
    const { resolver, d, requests } = setup();
    const plan = await resolver.resolve(d, { purpose: "download" });

    expect(Object.keys(plan).sort()).toEqual(["displayName", "expected", "expiry", "url"]);
    expect(plan).toMatchObject({ displayName: "S1_R1.fastq.gz", expected: { bytes: 1234 }, expiry: T0 + 15 * 60_000 });
    const url = new URL(plan.url);
    expect(url.origin).toBe("https://minio.lab.example:9000");
    expect(url.pathname).toBe(`/seq-runs/${KEY}`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(url.searchParams.get("X-Amz-Date")).toBe("20261203T100000Z");
    expect(JSON.stringify(plan)).not.toContain(CREDS.secretAccessKey);
    expect(structuredClone(plan)).toEqual(plan);

    // One exact-key list before presigning (verifies the keys and that the object still exists).
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.searchParams.get("prefix")).toBe(KEY);
  });

  it("presigns afresh on every call, so a retry or late dispatch never reuses an old signature", async () => {
    const { resolver, d, setNow } = setup();
    const first = await resolver.resolve(d, { purpose: "probe" });
    setNow(T0 + 40 * 60_000);
    const second = await resolver.resolve(d, { purpose: "download" });
    expect(new URL(second.url).searchParams.get("X-Amz-Date")).toBe("20261203T104000Z");
    expect(second.url).not.toBe(first.url);
    expect(second.expiry).toBe(T0 + 55 * 60_000);
  });

  it("omits expected bytes when the size is unknown", async () => {
    const { resolver, d } = setup();
    const plan: FetchPlan = await resolver.resolve({ ...d, size: null }, { purpose: "download" });
    expect(plan.expected).toBeUndefined();
  });

  it("pauses the run for a reconnect, without a request, once the user-entered expiry has passed", async () => {
    const { resolver, d, requests, setNow } = setup([], { expiresAt: T0 + 60_000 });
    setNow(T0 + 120_000);
    const err = await failure(resolver.resolve(d, { purpose: "download" }));
    expect(err).toBeInstanceOf(CredentialError);
    expect(err).toMatchObject({ kind: "s3", reason: "needs-user-gesture" });
    expect((err as Error).message).toMatch(/S1_R1\.fastq\.gz.*expired.*reconnect/i);
    expect(requests).toHaveLength(0);
    await expect(resolver.refreshBeforeDispatch!([d], {})).rejects.toMatchObject({ reason: "needs-user-gesture" });
  });

  it("turns an ExpiredToken reply mid-run into a pause that asks the user to reconnect", async () => {
    const { resolver, session, d, connectionId } = setup([{ status: 400, body: errorXml("ExpiredToken") }]);
    const err = await failure(resolver.resolve(d, { purpose: "download" }));
    expect(err).toMatchObject({ name: "CredentialError", kind: "s3", reason: "needs-user-gesture" });
    expect((err as Error).message).toContain("S1_R1.fastq.gz");
    expect((err as Error).message).toContain("seq-runs");
    expect((err as Error).message).toMatch(/reconnect/i);
    expect((err as Error).message).not.toContain(CREDS.accessKeyId);
    expect(session.status(connectionId)).toEqual({ state: "needs-reconnect", reason: "expired" });
  });

  it.each(["InvalidAccessKeyId", "SignatureDoesNotMatch"])("treats %s as rejected keys", async (code) => {
    const { resolver, session, d, connectionId } = setup([{ status: 403, body: errorXml(code) }]);
    await expect(resolver.resolve(d, { purpose: "download" })).rejects.toMatchObject({ kind: "s3", reason: "needs-user-gesture" });
    expect(session.status(connectionId)).toEqual({ state: "needs-reconnect", reason: "rejected" });
  });

  it("treats AccessDenied on the existence check as keys revoked since staging, and asks the user to reconnect", async () => {
    const { resolver, session, d, connectionId } = setup([{ status: 403, body: errorXml("AccessDenied") }]);
    const err = await failure(resolver.resolve(d, { purpose: "download" }));
    expect(err).toBeInstanceOf(CredentialError);
    expect(err).toMatchObject({ kind: "s3", reason: "needs-user-gesture" });
    expect((err as Error).message).toMatch(/S1_R1\.fastq\.gz.*no longer allowed.*seq-runs.*reconnect/i);
    expect((err as Error).message).not.toContain(CREDS.accessKeyId);
    expect(session.status(connectionId)).toEqual({ state: "needs-reconnect", reason: "rejected" });
  });

  it("dates the plan's expiry on the skew-corrected clock the URL was signed with", async () => {
    const skew = "<Error><Code>RequestTimeTooSkewed</Code><ServerTime>2026-12-03T10:20:00Z</ServerTime></Error>";
    const { resolver, d } = setup([{ status: 403, body: skew }]);
    const plan = await resolver.resolve(d, { purpose: "download" });
    expect(new URL(plan.url).searchParams.get("X-Amz-Date")).toBe("20261203T102000Z");
    expect(plan.expiry).toBe(T0 + 20 * 60_000 + 15 * 60_000);
  });

  it("pauses for a reconnect once the session already needs one, and when the page lost the keys", async () => {
    const a = setup();
    a.session.markNeedsReconnect(a.connectionId, "rejected");
    await expect(a.resolver.resolve(a.d, { purpose: "download" })).rejects.toMatchObject({ reason: "needs-user-gesture" });

    const b = setup([], { connect: false });
    const err = await failure(b.resolver.resolve(b.d, { purpose: "download" }));
    expect(err).toMatchObject({ kind: "s3", reason: "needs-user-gesture" });
    expect((err as Error).message).toMatch(/S1_R1\.fastq\.gz.*reconnect/i);
  });

  it("reports network and 5xx failures as retryable fetch errors", async () => {
    for (const reply of ["network", { status: 503 }] as S3Reply[]) {
      const { resolver, d } = setup([reply]);
      const err = await failure(resolver.resolve(d, { purpose: "download" }));
      expect(err).toBeInstanceOf(RemoteFetchError);
      expect(err).toMatchObject({ retryable: true, displayName: "S1_R1.fastq.gz" });
      expect((err as Error).message).not.toMatch(/X-Amz|AKID/);
    }
  });

  it("reports a deleted object as a non-retryable fetch error and leaves the session connected", async () => {
    const { resolver, session, d, connectionId } = setup([{ status: 200, body: listXml() }]);
    const err = await failure(resolver.resolve(d, { purpose: "download" }));
    expect(err).toBeInstanceOf(RemoteFetchError);
    expect(err).toMatchObject({ retryable: false, status: 404 });
    expect(session.status(connectionId).state).toBe("connected");
  });

  it("records the object as s3://bucket/key with endpoint_host and prefix, never a signature", () => {
    const { resolver, d } = setup();
    expect(resolver.toInputSource(d)).toEqual({
      uri: `s3://seq-runs/${KEY}`,
      attributes: { endpoint_host: "minio.lab.example:9000", prefix: "deliveries/plate-a/" },
    });
  });

  it("produces input-source records and provenance that pass the redaction guard", () => {
    const { resolver, connectionId } = setup();
    const ctx = { connectionId, connection: MINIO, prefix: "deliveries/plate-a/" };
    const plan = planS3Selection([
      { key: KEY, size: 1234 },
      { key: "deliveries/plate-a/S1_R2.fastq.gz", size: 1200 },
    ]);
    const matched = matchStagePayload({ pairs: buildS3StagePairs(plan, ctx), sourceLabel: "Cloud storage", inputSourceHints: { mode: "s3-bucket" } });
    const records = buildInputSources(matched.pairs, {}, buildResolverRegistry([resolver]));
    expect(records).toEqual([
      {
        sample: "S1",
        provider: "s3",
        mates: [
          { mate: 1, name: "S1_R1.fastq.gz", bytes: 1234, uri: `s3://seq-runs/${KEY}`, bytesVerified: false, md5Verified: false },
          { mate: 2, name: "S1_R2.fastq.gz", bytes: 1200, uri: "s3://seq-runs/deliveries/plate-a/S1_R2.fastq.gz", bytesVerified: false, md5Verified: false },
        ],
        attributes: { mode: "s3-bucket", endpoint_host: "minio.lab.example:9000", prefix: "deliveries/plate-a/" },
      },
    ]);
    const json = inputSourcesProvenanceJson(records)!;
    expect(json).toContain("s3://seq-runs/");
    expect(json).not.toMatch(/AKID|SESSION|s3cr3t|X-Amz/);
  });
});

const s3File = (connectionId: string, key: string): S3RemoteFastq => ({
  kind: "s3",
  name: key,
  size: 10,
  connectionId,
  endpointHost: "s3.us-west-2.amazonaws.com",
  bucket: "lab-bucket",
  key,
  region: "us-west-2",
  addressing: "virtual",
});

const profileFor = (id: string): S3ConnectionProfile => ({
  id,
  connection: { provider: "aws", bucket: "lab-bucket", region: "us-west-2" },
  addressing: "virtual",
  lastPrefix: "runs/",
  updatedAt: 1,
});

function fakeS3(connected: Set<string>, answer: (opened: { profile?: S3ConnectionProfile; notice: string }) => string | null) {
  const opened: Array<{ profile?: S3ConnectionProfile; notice: string }> = [];
  const provider = createS3Reconnect({
    session: { status: (id) => (connected.has(id) ? { state: "connected" } : { state: "disconnected" }) },
    profiles: { get: (id) => (id === "s3c_lab" ? profileFor(id) : undefined), lastUsed: () => profileFor("s3c_lab") },
    openConnectDialog: async (o) => {
      opened.push(o);
      const id = answer(o);
      if (id) connected.add(id);
      return id;
    },
  });
  return { provider, opened };
}

describe("S3 reconnect", () => {
  it("opens the credentials dialog on the descriptors' saved connection profile", async () => {
    const s3 = fakeS3(new Set(), () => "s3c_lab");
    await s3.provider.reconnect({ descriptors: [s3File("s3c_lab", "a.fq.gz"), s3File("s3c_lab", "b.fq.gz")] });
    expect(s3.opened).toHaveLength(1);
    expect(s3.opened[0]!.profile?.id).toBe("s3c_lab");
    expect(s3.opened[0]!.notice).toMatch(/lab-bucket/);
  });

  it("skips the dialog when this tab still holds keys for that connection", async () => {
    const s3 = fakeS3(new Set(["s3c_lab"]), () => null);
    await s3.provider.reconnect({ descriptors: [s3File("s3c_lab", "a.fq.gz")] });
    expect(s3.opened).toEqual([]);
  });

  it("rejects when the dialog is dismissed", async () => {
    const s3 = fakeS3(new Set(), () => null);
    await expect(s3.provider.reconnect({ descriptors: [s3File("s3c_lab", "a.fq.gz")] })).rejects.toThrow(/cancelled/i);
  });

  it("rejects when the user connects a different bucket", async () => {
    const s3 = fakeS3(new Set(), () => "s3c_other");
    await expect(s3.provider.reconnect({ descriptors: [s3File("s3c_lab", "a.fq.gz")] })).rejects.toThrow(/lab-bucket/);
  });
});
