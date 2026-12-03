import { describe, expect, it } from "vitest";
import { buildDemuxOptionsJson } from "../src/engine/runner";
import { DEFAULT_RUN_OPTIONS } from "../src/types";

describe("buildDemuxOptionsJson", () => {
  it("sends only the chemistry key, defaulting to auto", () => {
    expect(buildDemuxOptionsJson({ ...DEFAULT_RUN_OPTIONS })).toBe('{"chemistry":"auto"}');
  });

  it("ignores extra keys carried by older persisted run options", () => {
    const legacy = { ...DEFAULT_RUN_OPTIONS, chemistry: "2colour", trunc_q: 2 } as typeof DEFAULT_RUN_OPTIONS;
    expect(buildDemuxOptionsJson(legacy)).toBe('{"chemistry":"2colour"}');
  });

  it("sends a sample's chemistry hint explicitly when the run option is auto", () => {
    const opts = { ...DEFAULT_RUN_OPTIONS, chemistry: "auto" as const };
    expect(buildDemuxOptionsJson(opts, { chemistryHint: "2colour" })).toBe('{"chemistry":"2colour"}');
    expect(buildDemuxOptionsJson(opts, { chemistryHint: "4colour" })).toBe('{"chemistry":"4colour"}');
    expect(buildDemuxOptionsJson(opts, {})).toBe('{"chemistry":"auto"}');
  });

  it("lets an explicit run-level chemistry override a sample's hint", () => {
    expect(
      buildDemuxOptionsJson({ ...DEFAULT_RUN_OPTIONS, chemistry: "4colour" }, { chemistryHint: "2colour" })
    ).toBe('{"chemistry":"4colour"}');
    expect(
      buildDemuxOptionsJson({ ...DEFAULT_RUN_OPTIONS, chemistry: "2colour" }, { chemistryHint: "4colour" })
    ).toBe('{"chemistry":"2colour"}');
  });

  it("keeps the WASM key set to chemistry only when a hint is applied", () => {
    const json = buildDemuxOptionsJson({ ...DEFAULT_RUN_OPTIONS }, { chemistryHint: "2colour" });
    expect(Object.keys(JSON.parse(json))).toEqual(["chemistry"]);
  });
});
