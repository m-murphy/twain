import { describe, expect, it } from "vitest";
import { Md5, md5Hex } from "../src/lib/remote/md5";

const enc = new TextEncoder();

describe("streaming MD5 (RFC 1321)", () => {
  // RFC 1321 Appendix A.5 test suite
  const vectors: Array<[string, string]> = [
    ["", "d41d8cd98f00b204e9800998ecf8427e"],
    ["a", "0cc175b9c0f1b6a831c399e269772661"],
    ["abc", "900150983cd24fb0d6963f7d28e17f72"],
    ["message digest", "f96b697d7cb7938d525a2f31aaf161d0"],
    ["abcdefghijklmnopqrstuvwxyz", "c3fcd3d76192e4007dfb496cca67e13b"],
    [
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
      "d174ab98d277d9f5a5611c2c9f419d9f",
    ],
    [
      "12345678901234567890123456789012345678901234567890123456789012345678901234567890",
      "57edf4a22be3c955ac49da2e2107b67a",
    ],
  ];

  for (const [input, digest] of vectors) {
    it(`MD5("${input.length > 20 ? input.slice(0, 20) + "…" : input}")`, () => {
      expect(md5Hex(enc.encode(input))).toBe(digest);
      const h = new Md5();
      for (const ch of input) h.update(enc.encode(ch));
      expect(h.digestHex()).toBe(digest);
    });
  }

  it("gives the same digest for any chunk split (fuzz)", () => {
    let seed = 12345;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let trial = 0; trial < 40; trial++) {
      const len = Math.floor(rand() * 5000);
      const data = new Uint8Array(len);
      for (let i = 0; i < len; i++) data[i] = Math.floor(rand() * 256);
      const oneShot = md5Hex(data);
      const h = new Md5();
      let off = 0;
      while (off < len) {
        const step = 1 + Math.floor(rand() * 200);
        h.update(data.subarray(off, Math.min(len, off + step)));
        off += step;
      }
      expect(h.digestHex()).toBe(oneShot);
    }
  });

  it("matches a known digest for a 1 MiB buffer", () => {
    // 1 MiB of zero bytes: independently known MD5
    expect(md5Hex(new Uint8Array(1024 * 1024))).toBe("b6d81b360a5672d80c27430f39153e2c");
  });
});
