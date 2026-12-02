import { describe, expect, it } from "vitest";
import { detectWorkerHardware } from "../src/lib/workers";

describe("deviceMemory-aware worker detection", () => {
  it("caps low-RAM devices even with many CPU cores", () => {
    expect(
      detectWorkerHardware({ hardwareConcurrency: 8, deviceMemory: 2 }).recommended
    ).toBe(1);
    expect(
      detectWorkerHardware({ hardwareConcurrency: 8, deviceMemory: 4 })
    ).toMatchObject({ recommended: 2, cappedBy: "memory" });
  });

  it("caps high-core 8GB+ machines at 6 (or 4 with a large prior DB)", () => {
    expect(
      detectWorkerHardware({ hardwareConcurrency: 16, deviceMemory: 8 })
    ).toMatchObject({ recommended: 6, cappedBy: "ceiling" });
    expect(
      detectWorkerHardware({ hardwareConcurrency: 16, deviceMemory: 8, hasLargePrior: true })
    ).toMatchObject({ recommended: 4, cappedBy: "ceiling" });
  });

  it("falls back cleanly when deviceMemory is unavailable (Safari/Firefox)", () => {
    expect(
      detectWorkerHardware({ hardwareConcurrency: 4, deviceMemory: null })
    ).toMatchObject({ recommended: 3, deviceMemoryGb: null, cappedBy: "cpu" });
    expect(
      detectWorkerHardware({ hardwareConcurrency: 1, deviceMemory: null }).recommended
    ).toBe(1);
  });
});
