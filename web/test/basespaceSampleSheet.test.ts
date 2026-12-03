import { describe, expect, it } from "vitest";
import {
  discoverBaseSpaceSampleSheets,
  type BaseSpaceDiscoverySession,
  type StagedBaseSpaceDataset,
} from "../src/lib/basespaceSampleSheet";
import { layersToSourceRefs, mergeLayers, type SampleSheetLayer } from "../src/lib/sampleSheetMerge";
import { createBaseSpaceSheetProducer } from "../src/sampleSheet/producers/basespace";
import { listSampleSheetProducers } from "../src/sampleSheet/registry";
import type { BaseSpaceRemoteFastq, MatchedFastqPair } from "../src/types";

const API = "https://api.basespace.illumina.com";
const S3 = "https://bucket.s3.amazonaws.com";

const SHEET = [
  "[Header]",
  "FileFormatVersion,2",
  "RunName,MiSeq_Run_42",
  "[BCLConvert_Data]",
  "Sample_ID,index,index2",
  "ZNZ_101,ATTACTCG,TATAGCCT",
  "",
].join("\n");

const session: BaseSpaceDiscoverySession = { apiBase: API, projectTokens: { "p1": "tok-p1" } };

type Route = { status?: number; json?: unknown; text?: string };

/** Fake fetch over canned BaseSpace JSON keyed by path + query; records each call. */
function fakeFetch(routes: Record<string, Route>) {
  const calls: Array<{ url: string; token: string | null }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, token: headers.get("x-access-token") });
    const key = url.startsWith(API) ? url.slice(API.length) : url;
    const route = routes[key] ?? routes[key.split("?")[0]!];
    if (!route) return new Response(JSON.stringify({ ResponseStatus: { Message: "Not found" } }), { status: 404 });
    if (route.text !== undefined) return new Response(route.text, { status: route.status ?? 200 });
    return new Response(JSON.stringify(route.json ?? {}), {
      status: route.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { impl, calls };
}

const fastqDs = (id: string, appSessionId: string | null): StagedBaseSpaceDataset => ({
  datasetId: id,
  projectId: "p1",
  appSessionId,
});

const appSession = (id: string, name: string) => ({ Id: id, Name: name });

const runProperty = { Items: [{ Name: "Input.Runs", Type: "run[]", Items: [{ Id: "777", Name: "MiSeq_Run_42", ExperimentName: "MiSeq_Run_42" }] }] };

describe("BaseSpace SampleSheet discovery", () => {
  it("finds and downloads the sheet from the producing app session's non-FASTQ output dataset", async () => {
    const { impl, calls } = fakeFetch({
      "/v2/appsessions/as1": { json: appSession("as1", "BCL Convert 2024-01-01") },
      "/v2/appsessions/as1/properties": { json: runProperty },
      "/v2/projects/p1/datasets": {
        json: {
          Items: [
            { Id: "ds-fq", Name: "ZNZ_101", AppSession: { Id: "as1" }, DatasetType: { Id: "illumina.fastq.v1.8" } },
            { Id: "ds-rep", Name: "Reports", AppSession: { Id: "as1" }, DatasetType: { Id: "common.files" } },
            { Id: "ds-other", Name: "Reports", AppSession: { Id: "as9" }, DatasetType: { Id: "common.files" } },
          ],
          Paging: { DisplayedCount: 3, TotalCount: 3 },
        },
      },
      "/v2/datasets/ds-rep/files": {
        json: {
          Items: [
            { Id: "f-html", Name: "Demultiplex_Stats.csv", Path: "Reports/Demultiplex_Stats.csv" },
            { Id: "f-sheet", Name: "SampleSheet.csv", Path: "Reports/SampleSheet.csv" },
          ],
          Paging: { DisplayedCount: 2, TotalCount: 2 },
        },
      },
      "/v2/files/f-sheet/content": { json: { HrefContent: `${S3}/SampleSheet.csv?sig=1` } },
      [`${S3}/SampleSheet.csv?sig=1`]: { text: SHEET },
    });

    const outcomes = await discoverBaseSpaceSampleSheets({
      session,
      datasets: [fastqDs("ds-fq", "as1")],
      fetch: impl,
      now: () => 1700000000000,
    });

    expect(outcomes).toEqual([
      {
        status: "found",
        projectId: "p1",
        appSessionId: "as1",
        appSessionName: "BCL Convert 2024-01-01",
        runId: "777",
        runName: "MiSeq_Run_42",
        datasetIds: ["ds-fq"],
        sheet: { fileId: "f-sheet", fileName: "SampleSheet.csv", viaScope: "project" },
        text: SHEET,
        fetchedAt: 1700000000000,
      },
    ]);
    // Every BaseSpace API call carries the project token; the presigned download carries none.
    for (const c of calls) {
      expect(c.token).toBe(c.url.startsWith(S3) ? null : "tok-p1");
    }
  });

  it("reports the run as needing consent when the app session names a run but no sheet is reachable", async () => {
    const { impl } = fakeFetch({
      "/v2/appsessions/as2": { json: appSession("as2", "FASTQ Generation") },
      // Property shape seen in some apps: a string run ID under `Input.run-id`.
      "/v2/appsessions/as2/properties": { json: { Items: [{ Name: "Input.run-id", Type: "string", Content: "12345" }] } },
      "/v2/projects/p1/datasets": {
        json: { Items: [{ Id: "ds-fq", AppSession: { Id: "as2" }, DatasetType: { Id: "illumina.fastq.v1.8" } }] },
      },
    });

    const outcomes = await discoverBaseSpaceSampleSheets({ session, datasets: [fastqDs("ds-fq", "as2")], fetch: impl });

    expect(outcomes).toEqual([
      {
        status: "needs-run-consent",
        projectId: "p1",
        appSessionId: "as2",
        appSessionName: "FASTQ Generation",
        runId: "12345",
        datasetIds: ["ds-fq"],
      },
    ]);
  });

  it("ends at not-found for uploaded datasets without calling BaseSpace", async () => {
    const { impl, calls } = fakeFetch({});
    const outcomes = await discoverBaseSpaceSampleSheets({
      session,
      datasets: [fastqDs("up1", null), fastqDs("up2", null)],
      fetch: impl,
    });
    expect(outcomes).toMatchObject([
      { status: "not-found", reason: "uploaded-datasets", appSessionId: null, datasetIds: ["up1", "up2"] },
    ]);
    expect((outcomes[0] as { message: string }).message).toMatch(/uploaded, not generated by a BaseSpace app session/);
    expect(calls).toEqual([]);
  });

  it("keeps groups apart: one app session found, uploaded datasets not found", async () => {
    const { impl } = fakeFetch({
      "/v2/appsessions/as1": { json: { Id: "as1", Name: "BCL Convert", Properties: runProperty } },
      "/v2/projects/p1/datasets": {
        json: { Items: [{ Id: "ds-rep", AppSession: { Id: "as1" }, DatasetType: { Id: "common.files" } }] },
      },
      "/v2/datasets/ds-rep/files": { json: { Items: [{ Id: "f-sheet", Name: "SampleSheet.csv" }] } },
      "/v2/files/f-sheet/content": { json: { HrefContent: `${S3}/s.csv` } },
      [`${S3}/s.csv`]: { text: SHEET },
    });
    const outcomes = await discoverBaseSpaceSampleSheets({
      session,
      datasets: [fastqDs("ds-a", "as1"), fastqDs("up1", null), fastqDs("ds-b", "as1")],
      fetch: impl,
    });
    expect(outcomes.map((o) => [o.status, o.appSessionId, o.datasetIds])).toEqual([
      ["found", "as1", ["ds-a", "ds-b"]],
      ["not-found", null, ["up1"]],
    ]);
  });

  it("maps 401 to the reconnect message and 403 to the re-authorize message", async () => {
    const expired = fakeFetch({ "/v2/appsessions/as1": { status: 401, json: {} } });
    const denied = fakeFetch({
      "/v2/appsessions/as1": { json: appSession("as1", "BCL Convert") },
      "/v2/appsessions/as1/properties": { json: runProperty },
      "/v2/projects/p1/datasets": { status: 403, json: {} },
    });
    const [e401] = await discoverBaseSpaceSampleSheets({ session, datasets: [fastqDs("ds", "as1")], fetch: expired.impl });
    const [e403] = await discoverBaseSpaceSampleSheets({ session, datasets: [fastqDs("ds", "as1")], fetch: denied.impl });
    expect(e401).toMatchObject({
      status: "error",
      httpStatus: 401,
      message: "BaseSpace session expired or unauthorized. Please reconnect.",
    });
    expect(e403).toMatchObject({
      status: "error",
      httpStatus: 403,
      message: "BaseSpace denied access to this resource. Re-authorize project access.",
    });
  });

  it("falls back to the newest SampleSheet*.csv when there is no exact SampleSheet.csv", async () => {
    const { impl } = fakeFetch({
      "/v2/appsessions/as1": { json: appSession("as1", "BCL Convert") },
      "/v2/appsessions/as1/properties": { json: { Items: [] } },
      "/v2/projects/p1/datasets": {
        json: { Items: [{ Id: "ds-rep", AppSession: { Id: "as1" }, DatasetType: { Id: "common.files" } }] },
      },
      "/v2/datasets/ds-rep/files": {
        json: {
          Items: [
            { Id: "old", Name: "SampleSheet_v1.csv", DateCreated: "2024-01-01T00:00:00Z" },
            { Id: "new", Name: "SampleSheet_corrected.csv", DateCreated: "2024-02-01T00:00:00Z" },
          ],
        },
      },
      "/v2/files/new/content": { json: { HrefContent: `${S3}/new.csv` } },
      [`${S3}/new.csv`]: { text: SHEET },
    });
    const [o] = await discoverBaseSpaceSampleSheets({ session, datasets: [fastqDs("ds", "as1")], fetch: impl });
    expect(o).toMatchObject({ status: "found", sheet: { fileId: "new", fileName: "SampleSheet_corrected.csv" } });
  });

  it("reports not-found when the app session has neither a sheet nor an input run", async () => {
    const { impl } = fakeFetch({
      "/v2/appsessions/as1": { json: appSession("as1", "Custom app") },
      "/v2/appsessions/as1/properties": { json: { Items: [{ Name: "Input.label", Type: "string", Content: "x" }] } },
      "/v2/projects/p1/datasets": { json: { Items: [] } },
    });
    const [o] = await discoverBaseSpaceSampleSheets({ session, datasets: [fastqDs("ds", "as1")], fetch: impl });
    expect(o).toMatchObject({ status: "not-found", reason: "no-sheet", appSessionName: "Custom app" });
  });
});

describe("BaseSpace sample-sheet producer", () => {
  const pair = (sample: string, datasetId: string, appSessionId?: string): MatchedFastqPair => {
    const f = (name: string): BaseSpaceRemoteFastq => ({
      kind: "basespace",
      fileId: `${sample}-${name}`,
      name: `${sample}_${name}_001.fastq.gz`,
      size: 10,
      apiBase: API,
      projectId: "p1",
      datasetId,
      ...(appSessionId ? { appSessionId } : {}),
    });
    return { sample, r1: f("R1"), r2: f("R2"), totalBytes: 20, detectedRole: "sample" };
  };

  const foundRoutes = {
    "/v2/appsessions/as1": { json: { Id: "as1", Name: "BCL Convert", Properties: runProperty } },
    "/v2/projects/p1/datasets": {
      json: { Items: [{ Id: "ds-rep", AppSession: { Id: "as1" }, DatasetType: { Id: "common.files" } }] },
    },
    "/v2/datasets/ds-rep/files": { json: { Items: [{ Id: "f-sheet", Name: "SampleSheet.csv" }] } },
    "/v2/files/f-sheet/content": { json: { HrefContent: `${S3}/s.csv` } },
    [`${S3}/s.csv`]: { text: SHEET },
  };

  const stage = (
    producer: ReturnType<typeof createBaseSpaceSheetProducer>,
    pairs: MatchedFastqPair[],
    matchSource = "basespace"
  ) => {
    const proposed: SampleSheetLayer[] = [];
    const ac = new AbortController();
    const done = producer.onStaged({
      stagedSampleIds: pairs.map((p) => p.sample),
      pairs,
      matchSource,
      proposeLayer: (l) => proposed.push(l),
      signal: ac.signal,
    });
    return { proposed, ac, done };
  };

  it("is discovered from the plug-in directory", () => {
    expect(listSampleSheetProducers().some((p) => p.kind === "basespace" && p.onStaged)).toBe(true);
  });

  it("proposes a labelled basespace layer whose source descriptor names the run, app session and file", async () => {
    const producer = createBaseSpaceSheetProducer({
      getSession: () => session,
      fetch: fakeFetch(foundRoutes).impl,
      now: () => 1700000000000,
    });
    const { proposed, done } = stage(producer, [pair("ZNZ_101_S1_L001", "ds-fq", "as1")]);
    expect(producer.getStatus()).toEqual({ state: "searching" });
    await done;

    expect(proposed).toHaveLength(1);
    const layer = proposed[0]!;
    expect(layer).toMatchObject({
      kind: "basespace",
      label: "From BaseSpace: MiSeq_Run_42 / SampleSheet.csv (fetched automatically)",
      tiedToStaging: true,
      rows: [{ sample: "ZNZ_101", i7: "ATTACTCG", i5: "TATAGCCT" }],
    });
    expect(producer.getStatus()).toMatchObject({ state: "done", groups: [{ status: "found", layerId: layer.id }] });

    const merge = mergeLayers([layer], ["ZNZ_101_S1_L001"]);
    expect(layersToSourceRefs([layer], merge)).toEqual([
      {
        kind: "basespace",
        label: "From BaseSpace: MiSeq_Run_42 / SampleSheet.csv (fetched automatically)",
        externalIds: ["run:777", "appsession:as1", "file:f-sheet"],
        fetchedAt: 1700000000000,
        rowsMatched: 1,
        sheetVersion: "v2",
        sourceRef: {
          projectId: "p1",
          appSessionId: "as1",
          appSessionName: "BCL Convert",
          runId: "777",
          runName: "MiSeq_Run_42",
          fileId: "f-sheet",
          fileName: "SampleSheet.csv",
          viaScope: "project",
        },
      },
    ]);
  });

  it("shows the typed reason and proposes nothing for uploaded datasets", async () => {
    const producer = createBaseSpaceSheetProducer({ getSession: () => session, fetch: fakeFetch({}).impl });
    const { proposed, done } = stage(producer, [pair("X_S1", "up1")]);
    await done;
    expect(proposed).toEqual([]);
    expect(producer.getStatus()).toMatchObject({
      state: "done",
      groups: [{ status: "not-found", reason: "uploaded-datasets" }],
    });
  });

  it("stays idle for non-BaseSpace staging and resets when staging is cleared", async () => {
    const producer = createBaseSpaceSheetProducer({ getSession: () => session, fetch: fakeFetch(foundRoutes).impl });
    const local = stage(producer, [], "local");
    await local.done;
    expect(producer.getStatus()).toEqual({ state: "idle" });

    const bs = stage(producer, [pair("ZNZ_101_S1_L001", "ds-fq", "as1")]);
    await bs.done;
    expect(producer.getStatus()).toMatchObject({ state: "done" });
    bs.ac.abort();
    expect(producer.getStatus()).toEqual({ state: "idle" });
  });

  it("re-fetch proposes the sheet again under the same layer id", async () => {
    const producer = createBaseSpaceSheetProducer({ getSession: () => session, fetch: fakeFetch(foundRoutes).impl });
    const { proposed, done } = stage(producer, [pair("ZNZ_101_S1_L001", "ds-fq", "as1")]);
    await done;
    await producer.refetch();
    expect(proposed).toHaveLength(2);
    expect(proposed[1]!.id).toBe(proposed[0]!.id);
  });
});
