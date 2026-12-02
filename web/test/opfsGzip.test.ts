import { describe, expect, it } from "vitest";
import { gunzipBytes, gunzipToString, gzipBytes, gzipString } from "../src/storage/opfs";

describe("OPFS streaming gzip helpers", () => {
  it("compresses and decompresses multi-MB text without backpressure stalls", async () => {
    // ~5 MB realistic TSV-like output (would deadlock CompressionStream if writer awaited before reading)
    const row = "Sample_001\tPf3D7_07_v3-403222-403470-1B\tACGTACGTACGTACGTACGTACGTACGT\t142\t0.985\t-42.1\tNA\n";
    const bigText = row.repeat(60_000);
    expect(bigText.length).toBeGreaterThan(4_500_000);

    const { rawBytes, gz } = await gzipString(bigText);
    expect(rawBytes).toBe(bigText.length);
    expect(gz.byteLength).toBeGreaterThan(100);
    expect(gz.byteLength).toBeLessThan(rawBytes / 10);
    expect(gz[0]).toBe(0x1f);
    expect(gz[1]).toBe(0x8b);

    const restored = await gunzipToString(gz);
    expect(restored).toBe(bigText);
  });

  it("respects byteOffset and byteLength on sliced Uint8Array views", async () => {
    const backing = new TextEncoder().encode("PREFIX_PAYLOAD_DATA_SUFFIX");
    const slice = backing.subarray(7, 19); // "PAYLOAD_DATA"
    const gz = await gzipBytes(slice);
    const out = await gunzipBytes(gz);
    expect(new TextDecoder().decode(out)).toBe("PAYLOAD_DATA");
  });

  it("returns uncompressed bytes unchanged in gunzipBytes", async () => {
    const plain = new TextEncoder().encode("not-gzipped-text");
    const out = await gunzipBytes(plain);
    expect(out).toEqual(plain);
  });
});
