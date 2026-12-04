/** Auto-scaled transfer rates shown in the run progress view. */
import { describe, expect, it } from "vitest";
import { formatRate } from "../src/lib/format";

describe("formatRate", () => {
  it("shows KB/s below one megabyte per second and MB/s from there", () => {
    expect(formatRate(0)).toBe("0 KB/s");
    expect(formatRate(512)).toBe("0.5 KB/s");
    expect(formatRate(850 * 1024)).toBe("850 KB/s");
    expect(formatRate(1023 * 1024)).toBe("1023 KB/s");
    expect(formatRate(1024 * 1024)).toBe("1.0 MB/s");
    expect(formatRate(12.34 * 1024 * 1024)).toBe("12.3 MB/s");
    expect(formatRate(250 * 1024 * 1024)).toBe("250 MB/s");
  });

  it("treats a negative or non-finite rate as zero", () => {
    expect(formatRate(-5)).toBe("0 KB/s");
    expect(formatRate(Number.NaN)).toBe("0 KB/s");
  });
});
