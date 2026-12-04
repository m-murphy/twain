/**
 * Auto-discovered plug-ins. Each directory must register exactly the expected plug-ins, in menu
 * order, with distinct labels and orders, so menus never depend on glob order or label tiebreaks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverPlugins } from "../src/lib/discoverPlugins";
import { listExportDestinations } from "../src/lib/export/destinationRegistry";
import { listRunActions } from "../src/lib/export/runActionRegistry";
import { buildResolverRegistry, resolverRegistry } from "../src/lib/remote/resolverRegistry";
import { createBaseSpaceResolver } from "../src/lib/remote/resolvers/basespace";
import { listSampleSheetProducers } from "../src/sampleSheet/registry";
import type { CloudStorageMode } from "../src/sources/cloud/cloudMode";
import { buildCloudModeList, cloudStorageModes } from "../src/sources/cloud/cloudModes";
import type { FastqSourceTab } from "../src/sources/sourceTab";
import { buildSourceTabList, fastqSourceTabs } from "../src/sources/sourceTabs";
import gdriveTab from "../src/sources/tabs/gdrive";
import { fixtureRun } from "./fixtures/exportRun";

interface Listed {
  label?: string;
  order?: number;
}

function defaults<T>(modules: Record<string, { default?: T }>): T[] {
  return Object.values(modules).flatMap((m) => (m.default ? [m.default] : []));
}

/** Every source tab module, including tabs `available()` hides in this environment. */
const allSourceTabs = defaults<FastqSourceTab>(import.meta.glob("../src/sources/tabs/*.tsx", { eager: true })).sort(
  (a, b) => a.order - b.order
);

const directories: Array<[string, Array<Listed & { id: string }>, string[]]> = [
  ["FASTQ source tabs", allSourceTabs, ["local", "basespace", "cloud", "gdrive", "ena"]],
  ["cloud storage modes", cloudStorageModes, ["presigned", "s3"]],
  [
    "sample-sheet producers",
    listSampleSheetProducers().map((p) => ({ ...p, id: p.kind })),
    ["manual-upload", "basespace", "gsheets", "delivery-manifest", "s3-companion"],
  ],
  ["export destinations", listExportDestinations(), ["zip", "gdrive", "presigned", "s3"]],
  ["run actions", listRunActions(), ["gsheets-writeback"]],
  ["remote FASTQ resolvers", resolverRegistry.kinds().map((id) => ({ id })), ["basespace", "ena", "gdrive", "presigned", "s3"]],
];

describe("plug-in directories", () => {
  it.each(directories)("%s: registers the expected plug-ins in order, with distinct labels and orders", (_name, plugins, ids) => {
    expect(plugins.map((p) => p.id)).toEqual(ids);
    const labels = plugins.flatMap((p) => (p.label === undefined ? [] : [p.label]));
    const orders = plugins.flatMap((p) => (p.order === undefined ? [] : [p.order]));
    expect(new Set(labels).size).toBe(labels.length);
    expect(new Set(orders).size).toBe(orders.length);
  });

  it("wires staging hooks into the producers that react to staged FASTQs", () => {
    const staged = listSampleSheetProducers().filter((p) => p.onStaged).map((p) => p.kind);
    expect(staged).toEqual(["basespace", "delivery-manifest", "s3-companion"]);
  });

  it("lets only the destinations with their own transfer dialog opt out of Run Detail's progress panel", () => {
    expect(listExportDestinations().filter((d) => d.ownsProgressUi).map((d) => d.id)).toEqual(["presigned", "s3"]);
  });
});

describe("discoverPlugins", () => {
  it("collects each module's default export, in module order, skipping modules without one", () => {
    const modules: Record<string, { default?: { id: string } }> = {
      "./a.ts": { default: { id: "a" } },
      "./helpers.ts": {},
      "./b.ts": { default: { id: "b" } },
    };
    expect(discoverPlugins(modules, (p) => p.id, "widget").map((p) => p.id)).toEqual(["a", "b"]);
  });

  it("rejects two plug-ins with the same id, naming the plug-in type", () => {
    const modules = { "./a.ts": { default: { id: "x" } }, "./b.ts": { default: { id: "x" } } };
    expect(() => discoverPlugins(modules, (p: { id: string }) => p.id, "FASTQ source tab")).toThrow(/Duplicate FASTQ source tab `x`/);
  });
});

describe("list builders", () => {
  const entry = (id: string, order: number, available = true) => ({
    id,
    label: id,
    order,
    available: () => available,
    component: () => null,
  });

  it("source tabs: sorts by order, drops unavailable tabs and rejects duplicate ids", () => {
    const tab = (id: string, order: number, available?: boolean): FastqSourceTab => entry(id, order, available);
    expect(buildSourceTabList([tab("b", 20), tab("a", 10), tab("x", 5, false)]).map((t) => t.id)).toEqual(["a", "b"]);
    expect(() => buildSourceTabList([tab("a", 1), tab("a", 2)])).toThrow(/Duplicate FASTQ source tab `a`/);
  });

  it("cloud modes: sorts by order, drops unavailable modes and rejects duplicate ids", () => {
    const mode = (id: string, order: number, available?: boolean): CloudStorageMode => entry(id, order, available);
    expect(buildCloudModeList([mode("s3", 20), mode("presigned", 10), mode("x", 1, false)]).map((m) => m.id)).toEqual(["presigned", "s3"]);
    expect(() => buildCloudModeList([mode("a", 1), mode("a", 2)])).toThrow(/Duplicate cloud storage mode `a`/);
  });

  it("resolvers: names the missing resolver for an unregistered kind and rejects duplicates", () => {
    const reg = buildResolverRegistry([]);
    expect(() => reg.get("ena")).toThrow(/No resolver for `ena`.*resolvers\/ena\.ts/s);
    const r = createBaseSpaceResolver({ getSession: () => null });
    expect(() => buildResolverRegistry([r, r])).toThrow(/basespace/);
  });
});

describe("environment-dependent plug-ins", () => {
  const stubGoogle = (clientId: string, apiKey: string, projectNumber: string) => {
    vi.stubEnv("VITE_GOOGLE_CLIENT_ID", clientId);
    vi.stubEnv("VITE_GOOGLE_API_KEY", apiKey);
    vi.stubEnv("VITE_GOOGLE_PROJECT_NUMBER", projectNumber);
  };

  beforeEach(() => stubGoogle("", "", ""));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("shows the Google Drive tab only when all three Google values are configured", () => {
    expect(gdriveTab.available()).toBe(false);
    stubGoogle("id.apps.googleusercontent.com", "key", "");
    expect(gdriveTab.available()).toBe(false);
    stubGoogle("id.apps.googleusercontent.com", "key", "123");
    expect(gdriveTab.available()).toBe(true);
  });

  it("selects the ENA tab when New Run opens from an ENA deep link", () => {
    const enaTab = fastqSourceTabs.find((t) => t.id === "ena")!;
    const at = (hash: string) => vi.stubGlobal("window", { location: { hash }, history: { state: null } });
    at("#/new?source=ena&acc=PRJNA1252738&runs=SRR33216419");
    expect(enaTab.autoSelect?.()).toBe(true);
    at("#/new");
    expect(enaTab.autoSelect?.()).toBe(false);
    at("#/new?source=ena&acc=not-an-accession");
    expect(enaTab.autoSelect?.()).toBe(false);
  });

  describe("Google Sheets QC write-back", () => {
    const sheetsSource = {
      kind: "gsheets",
      label: "Google Sheets: Field 2026 › Samples",
      rowsMatched: 2,
      sourceRef: { spreadsheetId: "ss1", spreadsheetTitle: "Field 2026", tabs: [{ sheetId: 0, title: "Samples", layout: "long" }] },
    };
    const action = () => listRunActions().find((a) => a.id === "gsheets-writeback")!;

    it("is hidden for runs without a gsheets sample-sheet source, even when Google is configured", () => {
      stubGoogle("client", "key", "123");
      expect(action().available(fixtureRun())).toBe(false);
      expect(action().available(fixtureRun({ sampleSheetSources: [{ kind: "upload", label: "plate.csv", rowsMatched: 2 }] }))).toBe(false);
    });

    it("is offered on a completed run with a gsheets source only when Google is configured", () => {
      expect(action().available(fixtureRun({ sampleSheetSources: [sheetsSource] }))).toBe(false);
      stubGoogle("client", "key", "123");
      expect(action().available(fixtureRun({ sampleSheetSources: [sheetsSource] }))).toBe(true);
      expect(action().available(fixtureRun({ status: "failed", sampleSheetSources: [sheetsSource] }))).toBe(false);
    });
  });
});
