import { describe, expect, it } from "vitest";
import type { RemoteTextResult, RemoteTextTarget } from "../src/lib/cloud/remoteText";
import type { FetchPlan } from "../src/lib/remote/fetchPlan";
import { CredentialError } from "../src/lib/remote/fetchPlan";
import type { ListObjectsOptions, S3Object } from "../src/lib/s3/client";
import { detectCompanionSheets, loadCompanionPreview, type CompanionDeps, type CompanionSearch } from "../src/lib/s3/companionDetection";
import { companionSearchPrefixes, rankCompanionCandidates } from "../src/lib/s3/companionSheets";
import { createCompanionSheetStore } from "../src/lib/s3/companionStore";
import type { S3Connection } from "../src/lib/s3/providers";
import type { SampleSheetLayer } from "../src/lib/sampleSheetMerge";
import { createS3CompanionProducer } from "../src/sampleSheet/producers/s3Companion";
import type { S3RemoteFastq } from "../src/types";

const MINIO: S3Connection = { provider: "minio", bucket: "seq-runs", endpoint: "https://minio.lab.example:9000" };
const SEARCH: CompanionSearch = {
  connectionId: "s3c_1",
  connection: MINIO,
  stagePrefix: "runs/plate-a/",
  stagedSampleIds: ["S1", "S2", "S3"],
};

const PLATE_MAP = "sample\twell\nS1\tA01\nS2\tA02\nS3\tA03\n";
const OTHER = "sample\twell\nX1\tB01\nS1\tB02\n";

function fakeDeps(files: Record<string, string>, extra: { list?: S3Object[]; textFails?: string[]; resolveError?: Error } = {}) {
  const listed: (string | undefined)[] = [];
  const resolved: S3RemoteFastq[] = [];
  const fetched: RemoteTextTarget[] = [];
  const objects: S3Object[] = [
    ...Object.entries(files).map(([key, text]) => ({ key, size: text.length })),
    ...(extra.list ?? []),
  ];
  const deps: CompanionDeps = {
    client: {
      async listObjects(opts: ListObjectsOptions = {}) {
        listed.push(opts.prefix);
        expect(opts.recursive).toBeFalsy();
        const p = opts.prefix ?? "";
        const direct = objects.filter((o) => o.key.startsWith(p) && !o.key.slice(p.length).includes("/"));
        return { objects: direct, commonPrefixes: [], isTruncated: false };
      },
    },
    resolver: {
      async resolve(d: S3RemoteFastq): Promise<FetchPlan> {
        resolved.push(d);
        if (extra.resolveError) throw extra.resolveError;
        return { url: `https://minio.lab.example:9000/seq-runs/${d.key}?X-Amz-Signature=deadbeef`, displayName: d.name };
      },
    },
    async fetchText(target): Promise<RemoteTextResult> {
      fetched.push(target);
      const key = new URL(target.url).pathname.replace("/seq-runs/", "");
      if (extra.textFails?.includes(key)) return { kind: "too-large" };
      return { kind: "ok", text: files[key] ?? "" };
    },
    sniffers: [],
  };
  return { deps, listed, resolved, fetched };
}

describe("detectCompanionSheets", () => {
  it("lists the staged folder and its parent, downloads the best candidate through the s3 resolver and counts matches", async () => {
    const { deps, listed, resolved } = fakeDeps({ "runs/plate_map.tsv": PLATE_MAP, "runs/plate-a/S1_R1.fastq.gz": "@" });
    const result = await detectCompanionSheets(SEARCH, deps);
    expect(listed).toEqual(["runs/plate-a/", "runs/"]);
    expect(result.candidates.map((c) => c.key)).toEqual(["runs/plate_map.tsv"]);
    expect(resolved[0]).toMatchObject({ kind: "s3", bucket: "seq-runs", key: "runs/plate_map.tsv", connectionId: "s3c_1" });
    const best = result.best!;
    expect(best.matched).toBe(3);
    expect(best.total).toBe(3);
    expect(best.layer).toMatchObject({ kind: "s3-companion", tiedToStaging: true });
    expect(best.layer!.rows.map((r) => r.well)).toEqual(["A1", "A2", "A3"]);
    expect(best.layer!.label).toContain("plate_map.tsv");
    expect(best.layer!.label).toContain("3/3");
  });

  it("keeps the layer secret-free: the source reference is the bucket and key, never the signed URL", async () => {
    const { deps } = fakeDeps({ "runs/plate-a/SampleSheet.csv": "Sample_ID,Well\nS1,A01\n" });
    const { best } = await detectCompanionSheets(SEARCH, deps);
    const json = JSON.stringify(best!.layer);
    expect(json).not.toContain("X-Amz");
    expect(best!.layer!.sourceRef).toEqual({ uri: "s3://seq-runs/runs/plate-a/SampleSheet.csv", endpointHost: "minio.lab.example:9000" });
  });

  it("picks the previewed candidate that matches the most staged samples", async () => {
    const { deps } = fakeDeps({ "runs/plate-a/SampleSheet.csv": OTHER, "runs/plate-a/plate_map.tsv": PLATE_MAP });
    const { best, candidates } = await detectCompanionSheets(SEARCH, deps);
    expect(candidates[0]!.key).toBe("runs/plate-a/SampleSheet.csv");
    expect(best!.candidate.key).toBe("runs/plate-a/plate_map.tsv");
  });

  it("proposes nothing when no previewed sheet matches a staged sample", async () => {
    const { deps } = fakeDeps({ "runs/plate-a/map.tsv": "sample\twell\nZ9\tA01\n" });
    const result = await detectCompanionSheets(SEARCH, deps);
    expect(result.best).toBeNull();
    expect(result.previews[0]).toMatchObject({ matched: 0, total: 1 });
  });

  it("downloads at most `maxPreviews` candidates", async () => {
    const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`runs/plate-a/t${i}.tsv`, PLATE_MAP]));
    const { deps, fetched } = fakeDeps(files);
    const result = await detectCompanionSheets(SEARCH, deps, { maxPreviews: 2 });
    expect(fetched).toHaveLength(2);
    expect(result.candidates).toHaveLength(6);
  });

  it("reports a failed download per candidate without the signed URL", async () => {
    const { deps } = fakeDeps({ "runs/plate-a/plate_map.tsv": PLATE_MAP }, { textFails: ["runs/plate-a/plate_map.tsv"] });
    const preview = await loadCompanionPreview(SEARCH, (await detectCompanionSheets(SEARCH, deps)).candidates[0]!, deps);
    expect(preview.layer).toBeNull();
    expect(preview.error).toMatch(/plate_map\.tsv/);
    expect(preview.error).not.toContain("X-Amz");
  });

  it("reports a credential failure from the resolver", async () => {
    const err = new CredentialError("s3", "expired", "plate_map.tsv: the S3 credentials have expired. Reconnect.");
    const { deps } = fakeDeps({ "runs/plate-a/plate_map.tsv": PLATE_MAP }, { resolveError: err });
    const { best, previews } = await detectCompanionSheets(SEARCH, deps);
    expect(best).toBeNull();
    expect(previews[0]!.error).toContain("expired");
  });
});

describe("s3-companion producer", () => {
  function setup(files: Record<string, string>) {
    const store = createCompanionSheetStore();
    const { deps } = fakeDeps(files);
    const producer = createS3CompanionProducer({
      store,
      depsFor: (connectionId) => (connectionId === "s3c_1" ? deps : null),
    });
    const proposed: SampleSheetLayer[] = [];
    const run = (stagedSampleIds: string[], matchSource: string | null = "cloud") =>
      producer.onStaged!({ stagedSampleIds, pairs: [], matchSource, proposeLayer: (l) => proposed.push(l), signal: new AbortController().signal });
    return { store, producer, proposed, run };
  }

  it("proposes the best candidate for a bucket staging and remembers every candidate for the picker", async () => {
    const { store, proposed, run } = setup({ "runs/plate_map.tsv": PLATE_MAP, "runs/plate-a/extra.csv": OTHER });
    store.prepare(SEARCH);
    await run(["S3", "S1", "S2"]);
    expect(proposed).toHaveLength(1);
    expect(proposed[0]!.label).toContain("plate_map.tsv");
    const state = store.current(["S1", "S2", "S3"])!;
    expect(state.status).toBe("done");
    expect(state.candidates.map((c) => c.fileName)).toEqual(["plate_map.tsv", "extra.csv"]);
  });

  it("does nothing for another source tab or a different set of samples, and the prepared search is one-shot", async () => {
    const { store, proposed, run } = setup({ "runs/plate_map.tsv": PLATE_MAP });
    store.prepare(SEARCH);
    await run(["S1", "S2", "S3"], "local");
    await run(["S1", "S2", "S3"]);
    store.prepare(SEARCH);
    await run(["S1"]);
    expect(proposed).toHaveLength(0);
    expect(store.current(["S1"])).toBeNull();
  });

  it("does nothing when the connection is gone", async () => {
    const { store, proposed, run } = setup({ "runs/plate_map.tsv": PLATE_MAP });
    store.prepare({ ...SEARCH, connectionId: "s3c_gone" });
    await run(["S1", "S2", "S3"]);
    expect(proposed).toHaveLength(0);
  });
});

const obj = (key: string, size = 2048, lastModified?: string): S3Object => ({ key, size, ...(lastModified ? { lastModified } : {}) });
const PREFIX = SEARCH.stagePrefix;

describe("companionSearchPrefixes", () => {
  it.each([
    ["runs/plate-a/", ["runs/plate-a/", "runs/"]],
    ["runs/", ["runs/", ""]],
    ["", [""]],
    ["a/b/c/", ["a/b/c/", "a/b/"]],
  ])("searches %j and its parent", (prefix, expected) => {
    expect(companionSearchPrefixes(prefix)).toEqual(expected);
  });
});

describe("rankCompanionCandidates", () => {
  it.each<[string, string[], string[]]>([
    [
      "Illumina SampleSheet.csv beats a named plate map, which beats a bare table",
      ["runs/plate-a/results.tsv", "runs/plate-a/plate_map.tsv", "runs/plate-a/SampleSheet.csv"],
      ["runs/plate-a/SampleSheet.csv", "runs/plate-a/plate_map.tsv", "runs/plate-a/results.tsv"],
    ],
    [
      "a sheet in the staged folder beats the same kind of sheet in the parent",
      ["runs/samplesheet.tsv", "runs/plate-a/sample-sheet.csv"],
      ["runs/plate-a/sample-sheet.csv", "runs/samplesheet.tsv"],
    ],
    [
      "a named sheet in the parent beats a bare table in the staged folder",
      ["runs/plate-a/notes.csv", "runs/PlateMap.csv"],
      ["runs/PlateMap.csv", "runs/plate-a/notes.csv"],
    ],
    [
      "naming variants are recognised",
      ["runs/plate-a/Sample_Sheet.csv", "runs/plate-a/plate-layout.tsv", "runs/plate-a/batch7_metadata.tsv"],
      ["runs/plate-a/Sample_Sheet.csv", "runs/plate-a/plate-layout.tsv", "runs/plate-a/batch7_metadata.tsv"],
    ],
    [
      ".txt only counts with a sample-sheet name",
      ["runs/plate-a/README.txt", "runs/plate-a/md5sums.txt", "runs/plate-a/samples.txt"],
      ["runs/plate-a/samples.txt"],
    ],
    [
      "FASTQs, spreadsheets, hidden files and twain outputs are ignored",
      [
        "runs/plate-a/S1_R1.fastq.gz",
        "runs/plate-a/plate_map.xlsx",
        "runs/plate-a/.samplesheet.csv",
        "runs/plate-a/calls.tsv",
        "runs/plate-a/qc_summary.tsv",
        "runs/plate-a/calibration.tsv",
      ],
      [],
    ],
    [
      "keys outside the staged folder and its parent are ignored",
      ["runs/plate-a/sub/SampleSheet.csv", "other/SampleSheet.csv", "SampleSheet.csv", "runs/plate-a/map.tsv"],
      ["runs/plate-a/map.tsv"],
    ],
  ])("%s", (_name, keys, expected) => {
    expect(rankCompanionCandidates(keys.map((k) => obj(k)), PREFIX).map((c) => c.key)).toEqual(expected);
  });

  it("skips empty and oversized objects", () => {
    const ranked = rankCompanionCandidates(
      [obj("runs/plate-a/SampleSheet.csv", 0), obj("runs/plate-a/plate_map.tsv", 50 * 1024 * 1024), obj("runs/plate-a/x.tsv")],
      PREFIX
    );
    expect(ranked.map((c) => c.key)).toEqual(["runs/plate-a/x.tsv"]);
  });

  it("breaks ties by newest, then by key", () => {
    const ranked = rankCompanionCandidates(
      [
        obj("runs/plate-a/b.tsv", 10, "2026-01-01T00:00:00Z"),
        obj("runs/plate-a/a.tsv", 10, "2026-01-01T00:00:00Z"),
        obj("runs/plate-a/c.tsv", 10, "2026-06-01T00:00:00Z"),
      ],
      PREFIX
    );
    expect(ranked.map((c) => c.key)).toEqual(["runs/plate-a/c.tsv", "runs/plate-a/a.tsv", "runs/plate-a/b.tsv"]);
  });

  it("describes each candidate (file name, folder, why)", () => {
    const [illumina, parent] = rankCompanionCandidates([obj("runs/plate-a/SampleSheet.csv", 900), obj("runs/plate_map.tsv")], PREFIX);
    expect(illumina).toMatchObject({ fileName: "SampleSheet.csv", size: 900, location: "prefix", reason: "illumina" });
    expect(parent).toMatchObject({ fileName: "plate_map.tsv", location: "parent", reason: "plate-map" });
  });

  it("caps the list", () => {
    const many = Array.from({ length: 30 }, (_, i) => obj(`runs/plate-a/t${String(i).padStart(2, "0")}.tsv`));
    expect(rankCompanionCandidates(many, PREFIX, { limit: 5 })).toHaveLength(5);
  });

  it("at the bucket root searches only the root", () => {
    expect(rankCompanionCandidates([obj("SampleSheet.csv"), obj("x/plate_map.tsv")], "").map((c) => c.key)).toEqual(["SampleSheet.csv"]);
  });
});
