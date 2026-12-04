import { describe, expect, it } from "vitest";
import { genotypeOfCall, genotypeOfProfileState } from "../src/lib/resistance/genotype";
import { call } from "./resistanceFixtures";

describe("genotypeOfCall", () => {
  it("maps every call state to a biological cell state and a glyph", () => {
    expect(genotypeOfCall(call("S", "crt:76", "WT", { K: 1 }))).toEqual({ state: "wt", glyph: "·" });
    expect(genotypeOfCall(call("S", "crt:76", "SYN", { K: 1 }))).toEqual({ state: "wt", glyph: "·" });
    expect(genotypeOfCall(call("S", "crt:76", "MUT", { T: 1 }))).toEqual({ state: "mut", glyph: "T" });
    expect(genotypeOfCall(call("S", "crt:76", "MIXED", { K: 0.6, T: 0.4 }))).toEqual({ state: "mixed", glyph: "K/T" });
    expect(genotypeOfCall(call("S", "crt:76", "POLY_MUT", { N: 0.3, T: 0.7 }))).toEqual({ state: "poly", glyph: "T+" });
    expect(genotypeOfCall(call("S", "crt:76", "NO_CALL"))).toEqual({ state: "nocall", glyph: "" });
    expect(genotypeOfCall(call("S", "crt:76", "ARTEFACT"))).toEqual({ state: "uncallable", glyph: "fs" });
    expect(genotypeOfCall(undefined)).toEqual({ state: "nocall", glyph: "" });
  });

  it("shows a mutant that isn't the focus allele as 'other'", () => {
    expect(genotypeOfCall(call("S", "crt:76", "MUT", { N: 1 }), "T")).toEqual({ state: "other", glyph: "N" });
    expect(genotypeOfCall(call("S", "crt:76", "MUT", { T: 1 }), "T")).toEqual({ state: "mut", glyph: "T" });
  });

  it("maps multi-locus profile states", () => {
    expect(genotypeOfProfileState("CONFIRMED")).toEqual({ state: "confirmed", glyph: "✓" });
    expect(genotypeOfProfileState("POSSIBLE")).toEqual({ state: "possible", glyph: "?" });
    expect(genotypeOfProfileState("ABSENT")).toEqual({ state: "absent", glyph: "·" });
    expect(genotypeOfProfileState("INCOMPLETE")).toEqual({ state: "incomplete", glyph: "" });
  });
});
