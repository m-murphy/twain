import { describe, expect, it } from "vitest";
import { CredentialError } from "../src/lib/remote/fetchPlan";
import { createPresignedLinkStore } from "../src/lib/remote/presignedLinkStore";
import { resolverRegistry } from "../src/lib/remote/resolverRegistry";
import { createPresignedResolver } from "../src/lib/remote/resolvers/presigned";
import { presignedDescriptor } from "../src/lib/cloud/presignedDescriptors";

const NOW = Date.UTC(2026, 11, 3, 10, 30, 0);
const URL_SIGNED =
  "https://b.s3.us-west-2.amazonaws.com/run/S1_R1.fastq.gz?X-Amz-Date=20261203T100000Z&X-Amz-Expires=3600&X-Amz-Signature=sekrit";

function setup(size: number | null = 1234) {
  const store = createPresignedLinkStore();
  const resolver = createPresignedResolver({ store, now: () => NOW });
  const d = presignedDescriptor(store, { url: URL_SIGNED, fileName: "S1_R1.fastq.gz", size });
  return { store, resolver, d };
}

describe("presigned descriptors", () => {
  it("carry only a link id and a redacted URL, and survive structuredClone", () => {
    const { store, d } = setup();
    const clone = structuredClone(d);
    expect(clone).toEqual(d);
    expect(clone).toMatchObject({
      kind: "presigned",
      name: "S1_R1.fastq.gz",
      size: 1234,
      displayUrl: "https://b.s3.us-west-2.amazonaws.com/run/S1_R1.fastq.gz",
      sourceAttributes: { host: "b.s3.us-west-2.amazonaws.com" },
    });
    expect(JSON.stringify(clone)).not.toMatch(/sekrit|X-Amz/);
    expect(store.get(d.linkId)).toBe(URL_SIGNED);
  });
});

describe("presigned resolver", () => {
  it("is discovered from the plug-in directory", () => {
    expect(resolverRegistry.kinds()).toContain("presigned");
  });

  it("returns the stored signed URL as the plan, with expected bytes and expiry", async () => {
    const { resolver, d } = setup();
    await expect(resolver.resolve(d, { purpose: "download" })).resolves.toEqual({
      url: URL_SIGNED,
      displayName: "S1_R1.fastq.gz",
      expected: { bytes: 1234 },
      expiry: Date.UTC(2026, 11, 3, 11, 0, 0),
    });
  });

  it("omits expected bytes when the size is unknown", async () => {
    const { resolver, d } = setup(null);
    const plan = await resolver.resolve(d, { purpose: "probe" });
    expect(plan.expected).toBeUndefined();
  });

  it("pauses the run (needs the user to paste a fresh link) when the link expired", async () => {
    const store = createPresignedLinkStore();
    const resolver = createPresignedResolver({ store, now: () => NOW + 3600_000 });
    const d = presignedDescriptor(store, { url: URL_SIGNED, fileName: "S1_R1.fastq.gz", size: 1 });
    const err = await resolver.resolve(d, { purpose: "download" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CredentialError);
    expect(err).toMatchObject({ kind: "presigned", reason: "needs-user-gesture" });
    expect((err as Error).message).toMatch(/paste/i);
    expect((err as Error).message).toContain("S1_R1.fastq.gz");
    expect((err as Error).message).not.toMatch(/sekrit|X-Amz/);
  });

  it("fails the sample when the link is no longer in memory (page reloaded)", async () => {
    const { store, resolver, d } = setup();
    store.clear();
    await expect(resolver.resolve(d, { purpose: "download" })).rejects.toMatchObject({ kind: "presigned", reason: "rejected" });
    await expect(resolver.refreshBeforeDispatch!([d], {})).rejects.toMatchObject({ reason: "rejected" });
  });

  it("records the URL without its query string as the input source", () => {
    const { resolver, d } = setup();
    expect(resolver.toInputSource(d)).toEqual({
      uri: "https://b.s3.us-west-2.amazonaws.com/run/S1_R1.fastq.gz",
      attributes: { host: "b.s3.us-west-2.amazonaws.com" },
    });
    // Defensive: even a descriptor built elsewhere with a query string is recorded query-free.
    expect(resolver.toInputSource({ ...d, displayUrl: URL_SIGNED }).uri).toBe("https://b.s3.us-west-2.amazonaws.com/run/S1_R1.fastq.gz");
  });
});
