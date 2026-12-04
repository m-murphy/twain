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

  it("writes Unix 0755 permissions for .sh entries and explicit executable entries", async () => {
    const enc = new TextEncoder();
    const blob = buildZipBlob([
      { name: "bundle/run.sh", data: enc.encode("#!/usr/bin/env bash\n") },
      { name: "bundle/tool", data: enc.encode("bin"), executable: true },
      { name: "bundle/plain.sh", data: enc.encode("# not exec"), executable: false },
      { name: "bundle/data.tsv", data: enc.encode("a\tb\n") },
    ]);
    const buf = new Uint8Array(await blob.arrayBuffer());
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const dec = new TextDecoder();
    const cdOffset = dv.getUint32(buf.byteLength - 6, true);
    const cdCount = dv.getUint16(buf.byteLength - 12, true);
    expect(cdCount).toBe(4);

    const meta = new Map<string, { versionMadeBy: number; externalAttrs: number }>();
    let off = cdOffset;
    for (let i = 0; i < cdCount; i++) {
      expect(dv.getUint32(off, true)).toBe(0x02014b50);
      const versionMadeBy = dv.getUint16(off + 4, true);
      const nameLen = dv.getUint16(off + 28, true);
      const extraLen = dv.getUint16(off + 30, true);
      const commentLen = dv.getUint16(off + 32, true);
      const externalAttrs = dv.getUint32(off + 38, true);
      const name = dec.decode(buf.subarray(off + 46, off + 46 + nameLen));
      meta.set(name, { versionMadeBy, externalAttrs });
      off += 46 + nameLen + extraLen + commentLen;
    }

    const expectedExec = (0o100755 << 16) >>> 0;
    expect(meta.get("bundle/run.sh")).toEqual({ versionMadeBy: 0x0314, externalAttrs: expectedExec });
    expect(meta.get("bundle/tool")).toEqual({ versionMadeBy: 0x0314, externalAttrs: expectedExec });
    expect(meta.get("bundle/plain.sh")).toEqual({ versionMadeBy: 20, externalAttrs: 0 });
    expect(meta.get("bundle/data.tsv")).toEqual({ versionMadeBy: 20, externalAttrs: 0 });
  });
});
