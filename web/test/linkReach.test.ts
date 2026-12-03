import { describe, expect, it } from "vitest";
import { linksExpiringBeforeReach } from "../src/lib/cloud/linkReach";

const NOW = Date.UTC(2026, 11, 3, 10, 0, 0);
const MIN = 60_000;
const GiB = 1024 ** 3;
const mate = (name: string, bytes: number | null, expiresInMin?: number) => ({
  name,
  bytes,
  ...(expiresInMin === undefined ? {} : { expiry: NOW + expiresInMin * MIN }),
});

// Defaults under test: a 30-minute floor plus queued bytes at 2 MiB/s.
describe("linksExpiringBeforeReach", () => {
  it("warns about a first-pair link only when it expires within the floor", () => {
    const warnings = linksExpiringBeforeReach([[mate("S1_R1", 100, 20), mate("S1_R2", 100, 40)]], NOW);
    expect(warnings).toEqual([{ pair: 0, mate: 0, name: "S1_R1", expiry: NOW + 20 * MIN, reachMs: 30 * MIN }]);
  });

  it("pushes a later pair's horizon out by the bytes queued ahead of it", () => {
    // 6 GiB ahead at 2 MiB/s is 3072 s (51.2 min), so the second pair is reached after ~81 min.
    const warnings = linksExpiringBeforeReach(
      [
        [mate("S1_R1", 3 * GiB, 60), mate("S1_R2", 3 * GiB, 60)],
        [mate("S2_R1", 1 * GiB, 60), mate("S2_R2", 1 * GiB, 90)],
      ],
      NOW
    );
    expect(warnings).toEqual([{ pair: 1, mate: 0, name: "S2_R1", expiry: NOW + 60 * MIN, reachMs: 30 * MIN + 3072_000 }]);
  });

  it("counts a mate of unknown size as the largest known mate", () => {
    const warnings = linksExpiringBeforeReach(
      [
        [mate("S1_R1", 3 * GiB), mate("S1_R2", null)],
        [mate("S2_R1", 100, 70), mate("S2_R2", 100)],
      ],
      NOW
    );
    expect(warnings.map((w) => [w.name, w.reachMs])).toEqual([["S2_R1", 30 * MIN + 3072_000]]);
  });

  it("ignores links without an encoded expiry and links that have already expired", () => {
    expect(linksExpiringBeforeReach([[mate("S1_R1", 100), mate("S1_R2", 100, -5)]], NOW)).toEqual([]);
  });

  it("accepts a different throughput and floor", () => {
    const warnings = linksExpiringBeforeReach(
      [[mate("S1_R1", 600, 5), mate("S1_R2", 600, 5)], [mate("S2_R1", 1, 5), mate("S2_R2", 1, 30)]],
      NOW,
      { throughputBytesPerSec: 1, floorMs: 0 }
    );
    expect(warnings.map((w) => w.name)).toEqual(["S2_R1"]);
  });
});
