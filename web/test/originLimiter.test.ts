import { describe, expect, it } from "vitest";
import { DOWNLOAD_ORIGIN_LIMITS, cappedConcurrency } from "../src/engine/originLimiter";

const ENA = "https://ftp.sra.ebi.ac.uk";

describe("cappedConcurrency", () => {
  it("caps an all-ENA run at 3 samples", () => {
    expect(cappedConcurrency([[ENA, ENA], [ENA, ENA]], 8, DOWNLOAD_ORIGIN_LIMITS)).toBe(3);
    expect(cappedConcurrency([[ENA, ENA]], 1, DOWNLOAD_ORIGIN_LIMITS)).toBe(1);
  });

  it("leaves local, unknown-origin and mixed runs at the full pool", () => {
    expect(cappedConcurrency([[null, null]], 8, DOWNLOAD_ORIGIN_LIMITS)).toBe(8);
    expect(cappedConcurrency([[ENA, ENA], [null, null]], 8, DOWNLOAD_ORIGIN_LIMITS)).toBe(8);
    expect(cappedConcurrency([["https://other.example", null]], 8, DOWNLOAD_ORIGIN_LIMITS)).toBe(8);
  });

  it("adds the limits of every capped origin a run uses", () => {
    const limits = { [ENA]: 3, "https://slow.example": 2 };
    expect(cappedConcurrency([[ENA, ENA], ["https://slow.example", null]], 8, limits)).toBe(5);
  });
});
