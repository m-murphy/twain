import { describe, expect, it } from "vitest";
import {
  discoverBaseSpaceSampleSheets,
  type BaseSpaceDiscoverySession,
  type StagedBaseSpaceDataset,
} from "../src/lib/basespaceSampleSheet";
import type { SampleSheetLayer } from "../src/lib/sampleSheetMerge";
import { createBaseSpaceSheetProducer } from "../src/sampleSheet/producers/basespace";
import type { BaseSpaceRemoteFastq, MatchedFastqPair } from "../src/types";

const API = "https://api.basespace.illumina.com";
const S3 = "https://bucket.s3.amazonaws.com";
const SHEET = "[Header]\nFileFormatVersion,2\n[BCLConvert_Data]\nSample_ID,index,index2\nZNZ_101,ATTACTCG,TATAGCCT\n";

type Route = { status?: number; json?: unknown; text?: string };

/** Fake fetch over canned BaseSpace JSON keyed by path + query (or path alone); records each call. */
function fakeFetch(routes: Record<string, Route>) {
  const calls: Array<{ url: string; token: string | null }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, token: new Headers(init?.headers).get("x-access-token") });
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

const staged: StagedBaseSpaceDataset[] = [{ datasetId: "ds-fq", projectId: "p1", appSessionId: "as2" }];

const runSession: BaseSpaceDiscoverySession = {
  apiBase: API,
  projectTokens: { p1: "tok-p1" },
  runTokens: { "12345": "tok-run" },
};

// Project access finds the input run but no sheet, so only the run token can reach it.
const projectRoutes: Record<string, Route> = {
  "/v2/appsessions/as2": { json: { Id: "as2", Name: "FASTQ Generation" } },
  "/v2/appsessions/as2/properties": {
    json: { Items: [{ Name: "Input.Runs", Type: "run[]", Items: [{ Id: "12345", ExperimentName: "NextSeq_Run_7" }] }] },
  },
  "/v2/projects/p1/datasets": {
    json: { Items: [{ Id: "ds-fq", AppSession: { Id: "as2" }, DatasetType: { Id: "illumina.fastq.v1.8" } }] },
  },
};

describe("BaseSpace SampleSheet discovery with run access", () => {
  it("lists the run's root .csv files with the run token and reads SampleSheet.csv", async () => {
    const { impl, calls } = fakeFetch({
      ...projectRoutes,
      "/v2/runs/12345/files": {
        json: {
          Items: [
            { Id: "rf-stats", Name: "RunStats.csv", Path: "RunStats.csv", DateCreated: "2024-03-02T00:00:00Z" },
            { Id: "rf-corr", Name: "SampleSheet_corrected.csv", Path: "SampleSheet_corrected.csv", DateCreated: "2024-03-02T00:00:00Z" },
            { Id: "rf-sheet", Name: "SampleSheet.csv", Path: "SampleSheet.csv", DateCreated: "2024-03-01T00:00:00Z" },
          ],
          Paging: { DisplayedCount: 3, TotalCount: 3 },
        },
      },
      "/v2/files/rf-sheet/content": { json: { HrefContent: `${S3}/run-sheet.csv` } },
      [`${S3}/run-sheet.csv`]: { text: SHEET },
    });

    const outcomes = await discoverBaseSpaceSampleSheets({
      session: runSession,
      datasets: staged,
      fetch: impl,
      now: () => 1700000000000,
    });

    expect(outcomes).toEqual([
      {
        status: "found",
        projectId: "p1",
        appSessionId: "as2",
        appSessionName: "FASTQ Generation",
        runId: "12345",
        runName: "NextSeq_Run_7",
        datasetIds: ["ds-fq"],
        sheet: { fileId: "rf-sheet", fileName: "SampleSheet.csv", viaScope: "run" },
        text: SHEET,
        fetchedAt: 1700000000000,
      },
    ]);
    const runCalls = calls.filter((c) => c.url.includes("/v2/runs/") || c.url.includes("/v2/files/rf-"));
    expect(runCalls).toHaveLength(2);
    for (const c of runCalls) expect(c.token).toBe("tok-run");
    const listUrl = new URL(runCalls[0]!.url);
    expect(listUrl.searchParams.get("extensions")).toBe(".csv");
    expect(listUrl.searchParams.get("directory")).toBe("/");
  });

  it("falls back to the newest root SampleSheet*.csv and ignores sheets in subfolders", async () => {
    const { impl } = fakeFetch({
      ...projectRoutes,
      "/v2/runs/12345/files": {
        json: {
          Items: [
            { Id: "old", Name: "SampleSheet_v1.csv", Path: "SampleSheet_v1.csv", DateCreated: "2024-01-01T00:00:00Z" },
            { Id: "new", Name: "SampleSheet_v2.csv", Path: "SampleSheet_v2.csv", DateCreated: "2024-02-01T00:00:00Z" },
            { Id: "nested", Name: "SampleSheet.csv", Path: "Analysis/1/Data/SampleSheet.csv", DateCreated: "2024-03-01T00:00:00Z" },
          ],
        },
      },
      "/v2/files/new/content": { json: { HrefContent: `${S3}/v2.csv` } },
      [`${S3}/v2.csv`]: { text: SHEET },
    });
    const [o] = await discoverBaseSpaceSampleSheets({ session: runSession, datasets: staged, fetch: impl });
    expect(o).toMatchObject({ status: "found", sheet: { fileId: "new", fileName: "SampleSheet_v2.csv", viaScope: "run" } });
  });

  it("reports not-found naming the run when its root has no sheet", async () => {
    const { impl } = fakeFetch({
      ...projectRoutes,
      "/v2/runs/12345/files": { json: { Items: [{ Id: "rf-stats", Name: "RunStats.csv", Path: "RunStats.csv" }] } },
    });
    const [o] = await discoverBaseSpaceSampleSheets({ session: runSession, datasets: staged, fetch: impl });
    expect(o).toMatchObject({ status: "not-found", reason: "no-sheet", runId: "12345" });
    expect((o as { message: string }).message).toContain("NextSeq_Run_7");
  });

  it("asks for run consent again when BaseSpace refuses the stored run token", async () => {
    const { impl } = fakeFetch({ ...projectRoutes, "/v2/runs/12345/files": { status: 403, json: {} } });
    const [o] = await discoverBaseSpaceSampleSheets({ session: runSession, datasets: staged, fetch: impl });
    expect(o).toMatchObject({ status: "needs-run-consent", runId: "12345" });
    expect((o as { message?: string }).message).toMatch(/HTTP 403/);
  });

  it("still asks for consent when the session only holds a token for a different run", async () => {
    const { impl, calls } = fakeFetch(projectRoutes);
    const [o] = await discoverBaseSpaceSampleSheets({
      session: { ...runSession, runTokens: { "999": "tok-other" } },
      datasets: staged,
      fetch: impl,
    });
    expect(o).toMatchObject({ status: "needs-run-consent", runId: "12345" });
    expect(calls.some((c) => c.url.includes("/v2/runs/"))).toBe(false);
  });
});

describe("BaseSpace sample-sheet producer run consent", () => {
  const pair = (sample: string): MatchedFastqPair => {
    const f = (name: string): BaseSpaceRemoteFastq => ({
      kind: "basespace",
      fileId: `${sample}-${name}`,
      name: `${sample}_${name}_001.fastq.gz`,
      size: 10,
      apiBase: API,
      projectId: "p1",
      datasetId: "ds-fq",
      appSessionId: "as2",
    });
    return { sample, r1: f("R1"), r2: f("R2"), totalBytes: 20, detectedRole: "sample" };
  };

  const routes: Record<string, Route> = {
    ...projectRoutes,
    "/v2/runs/12345/files": { json: { Items: [{ Id: "rf-sheet", Name: "SampleSheet.csv", Path: "SampleSheet.csv" }] } },
    "/v2/files/rf-sheet/content": { json: { HrefContent: `${S3}/run-sheet.csv` } },
    [`${S3}/run-sheet.csv`]: { text: SHEET },
  };

  const stage = (producer: ReturnType<typeof createBaseSpaceSheetProducer>) => {
    const proposed: SampleSheetLayer[] = [];
    const pairs = [pair("ZNZ_101_S1_L001")];
    const done = producer.onStaged({
      stagedSampleIds: pairs.map((p) => p.sample),
      pairs,
      matchSource: "basespace",
      proposeLayer: (l) => proposed.push(l),
      signal: new AbortController().signal,
    });
    return { proposed, done };
  };

  it("asks for the run, stores the grant and proposes the run's sheet", async () => {
    const session: BaseSpaceDiscoverySession = { apiBase: API, projectTokens: { p1: "tok-p1" }, runTokens: {} };
    const asked: string[] = [];
    const producer = createBaseSpaceSheetProducer({
      getSession: () => session,
      fetch: fakeFetch(routes).impl,
      authorizeRun: async (runId) => {
        asked.push(runId);
        session.runTokens = { ...session.runTokens, [runId]: "tok-run" };
      },
    });
    const { proposed, done } = stage(producer);
    await done;
    expect(producer.getStatus()).toMatchObject({ state: "done", groups: [{ status: "needs-run-consent", runId: "12345" }] });
    expect(proposed).toHaveLength(0);

    await producer.requestRunAccess("12345");

    expect(asked).toEqual(["12345"]);
    expect(proposed).toHaveLength(1);
    expect(proposed[0]!.sourceRef).toMatchObject({ runId: "12345", fileId: "rf-sheet", viaScope: "run" });
    expect(producer.getStatus()).toMatchObject({ state: "done", groups: [{ status: "found" }] });
    expect(producer.getRunConsent()).toEqual({});
  });

  it("forgets a stored run token that BaseSpace refused", async () => {
    const forgotten: string[] = [];
    const producer = createBaseSpaceSheetProducer({
      getSession: () => runSession,
      fetch: fakeFetch({ ...projectRoutes, "/v2/runs/12345/files": { status: 401, json: {} } }).impl,
      forgetRunToken: (runId) => forgotten.push(runId),
    });
    const { done } = stage(producer);
    await done;
    expect(producer.getStatus()).toMatchObject({ state: "done", groups: [{ status: "needs-run-consent", runId: "12345" }] });
    expect(forgotten).toEqual(["12345"]);
  });

  it("keeps staging usable without a sheet when run access is declined", async () => {
    const session: BaseSpaceDiscoverySession = { apiBase: API, projectTokens: { p1: "tok-p1" }, runTokens: {} };
    const producer = createBaseSpaceSheetProducer({
      getSession: () => session,
      fetch: fakeFetch(routes).impl,
      authorizeRun: async () => {
        throw new Error("BaseSpace sign-in window was closed before authorization completed.");
      },
    });
    const { proposed, done } = stage(producer);
    await done;

    await producer.requestRunAccess("12345");

    expect(proposed).toHaveLength(0);
    expect(producer.getStatus()).toMatchObject({ state: "done", groups: [{ status: "needs-run-consent", runId: "12345" }] });
    const consent = producer.getRunConsent()["12345"];
    expect(consent).toMatchObject({ state: "declined" });
    const message = consent?.state === "declined" ? consent.message : "";
    expect(message).toMatch(/window was closed/);
    expect(message).toMatch(/upload/i);
  });
});
