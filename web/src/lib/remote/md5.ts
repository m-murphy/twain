/**
 * Incremental MD5 (RFC 1321), zero dependencies. WebCrypto has no MD5, and providers such as ENA
 * publish MD5 checksums, so streamed downloads are hashed chunk by chunk with `update()` and
 * checked with `digestHex()` at the end.
 */

const S = new Uint8Array([
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9,
  14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15,
  21, 6, 10, 15, 21,
]);

const K = new Int32Array(64);
for (let i = 0; i < 64; i++) {
  K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) | 0;
}

export class Md5 {
  private a = 0x67452301 | 0;
  private b = 0xefcdab89 | 0;
  private c = 0x98badcfe | 0;
  private d = 0x10325476 | 0;
  private readonly block = new Uint8Array(64);
  private readonly words = new Int32Array(16);
  private blockLen = 0;
  private totalBytes = 0;
  private finished = false;

  update(chunk: Uint8Array): this {
    if (this.finished) throw new Error("Md5.update() called after digestHex()");
    this.totalBytes += chunk.byteLength;
    let off = 0;
    if (this.blockLen > 0) {
      const take = Math.min(64 - this.blockLen, chunk.byteLength);
      this.block.set(chunk.subarray(0, take), this.blockLen);
      this.blockLen += take;
      off = take;
      if (this.blockLen < 64) return this;
      this.compress(this.block, 0);
      this.blockLen = 0;
    }
    while (off + 64 <= chunk.byteLength) {
      this.compress(chunk, off);
      off += 64;
    }
    if (off < chunk.byteLength) {
      this.block.set(chunk.subarray(off), 0);
      this.blockLen = chunk.byteLength - off;
    }
    return this;
  }

  digestHex(): string {
    if (!this.finished) {
      this.finished = true;
      const bitLenLo = (this.totalBytes * 8) >>> 0;
      const bitLenHi = Math.floor(this.totalBytes / 0x20000000) >>> 0;
      this.block[this.blockLen++] = 0x80;
      if (this.blockLen > 56) {
        this.block.fill(0, this.blockLen);
        this.compress(this.block, 0);
        this.blockLen = 0;
      }
      this.block.fill(0, this.blockLen);
      for (let i = 0; i < 4; i++) {
        this.block[56 + i] = (bitLenLo >>> (8 * i)) & 0xff;
        this.block[60 + i] = (bitLenHi >>> (8 * i)) & 0xff;
      }
      this.compress(this.block, 0);
    }
    let hex = "";
    for (const v of [this.a, this.b, this.c, this.d]) {
      for (let i = 0; i < 4; i++) {
        hex += ((v >>> (8 * i)) & 0xff).toString(16).padStart(2, "0");
      }
    }
    return hex;
  }

  private compress(buf: Uint8Array, off: number): void {
    const x = this.words;
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      x[i] = buf[j]! | (buf[j + 1]! << 8) | (buf[j + 2]! << 16) | (buf[j + 3]! << 24);
    }
    let a = this.a;
    let b = this.b;
    let c = this.c;
    let d = this.d;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) & 15;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) & 15;
      }
      const tmp = d;
      d = c;
      c = b;
      const sum = (a + f + K[i]! + x[g]!) | 0;
      const s = S[i]!;
      b = (b + ((sum << s) | (sum >>> (32 - s)))) | 0;
      a = tmp;
    }
    this.a = (this.a + a) | 0;
    this.b = (this.b + b) | 0;
    this.c = (this.c + c) | 0;
    this.d = (this.d + d) | 0;
  }
}

export function md5Hex(data: Uint8Array): string {
  return new Md5().update(data).digestHex();
}
