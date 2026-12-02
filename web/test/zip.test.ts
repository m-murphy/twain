import { describe, expect, it } from "vitest";
import { buildZipBlob } from "../src/lib/zip";

describe("ZIP bundle builder", () => {
  it("produces a valid ZIP archive header and footer", async () => {
    const blob = buildZipBlob([
      { name: "run/calls.tsv", data: new TextEncoder().encode("sample\tlocus\nS1\tL1\n") },
      { name: "run/samples.tsv", data: new TextEncoder().encode("sample\tpairs\nS1\t100\n") },
    ]);
    const buf = new Uint8Array(await blob.arrayBuffer());
    // PK\x03\x04 local header
    expect(buf[0]).toBe(0x50);
    expect(buf[1]).toBe(0x4b);
    expect(buf[2]).toBe(0x03);
    expect(buf[3]).toBe(0x04);
    // PK\x05\x06 EOCD at end - 22
    const eocd = buf.length - 22;
    expect(buf[eocd]).toBe(0x50);
    expect(buf[eocd + 1]).toBe(0x4b);
    expect(buf[eocd + 2]).toBe(0x05);
    expect(buf[eocd + 3]).toBe(0x06);
  });
});
