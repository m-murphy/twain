/**
 * Google Picker gateway. `pick(mode)` loads the Picker lazily (gapi `picker` module), shows it with
 * the session token, and returns plain descriptors. `drive.file` grants access to exactly what the
 * user picks here. Mode specs and result mapping are pure and tested; `pick` is browser-only.
 *
 * Modes: `fastq` (05), `spreadsheet` (07), `folder` (09 export destination), `exportFolder` and
 * `exportFiles` (11: an export folder, or the files inside one shared from another account).
 */
import { getGoogleConfig } from "./config";
import { FOLDER_MIME_TYPE, SPREADSHEET_MIME_TYPE } from "./rest/drive";
import { GAPI_SCRIPT_URL, loadScriptOnce } from "./scripts";

export type PickMode = "fastq" | "spreadsheet" | "folder" | "exportFolder" | "exportFiles";

export interface PickedItem {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
  resourceKey?: string;
  parentId?: string;
}

export interface PickerViewSpec {
  viewId: "DOCS" | "SPREADSHEETS" | "FOLDERS";
  mimeTypes?: string[];
  includeFolders: boolean;
  selectFolders: boolean;
  multiselect: boolean;
  sharedDrives: boolean;
  title: string;
}

export const FASTQ_MIME_TYPES = ["application/gzip", "application/x-gzip", "application/octet-stream", "text/plain"];

export function pickerSpec(mode: PickMode): PickerViewSpec {
  switch (mode) {
    case "fastq":
      return {
        viewId: "DOCS",
        mimeTypes: FASTQ_MIME_TYPES,
        includeFolders: true,
        selectFolders: false,
        multiselect: true,
        sharedDrives: true,
        title: "Select FASTQ files (.fastq.gz)",
      };
    case "spreadsheet":
      return {
        viewId: "SPREADSHEETS",
        mimeTypes: [SPREADSHEET_MIME_TYPE],
        includeFolders: false,
        selectFolders: false,
        multiselect: false,
        sharedDrives: true,
        title: "Select a Google Sheet",
      };
    case "folder":
      return {
        viewId: "FOLDERS",
        mimeTypes: [FOLDER_MIME_TYPE],
        includeFolders: true,
        selectFolders: true,
        multiselect: false,
        sharedDrives: true,
        title: "Choose a folder to save the run in",
      };
    case "exportFolder":
      return {
        viewId: "FOLDERS",
        mimeTypes: [FOLDER_MIME_TYPE],
        includeFolders: true,
        selectFolders: true,
        multiselect: false,
        sharedDrives: true,
        title: "Choose a twain export folder",
      };
    case "exportFiles":
      return {
        viewId: "DOCS",
        includeFolders: true,
        selectFolders: true,
        multiselect: true,
        sharedDrives: true,
        title: "Select every file in the twain export folder (and its evidence folder)",
      };
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** Maps Picker `docs` to descriptors, dropping entries without an id. Native Google files report size 0: omitted. */
export function toPickedItems(docs: readonly unknown[]): PickedItem[] {
  const items: PickedItem[] = [];
  for (const doc of docs) {
    if (typeof doc !== "object" || doc === null) continue;
    const get = (key: string): unknown => Reflect.get(doc, key);
    const id = str(get("id"));
    if (!id) continue;
    const size = Number(get("sizeBytes"));
    const resourceKey = str(get("resourceKey"));
    const parentId = str(get("parentId"));
    items.push({
      id,
      name: str(get("name")) ?? id,
      mimeType: str(get("mimeType")) ?? "application/octet-stream",
      ...(Number.isFinite(size) && size > 0 ? { sizeBytes: size } : {}),
      ...(resourceKey ? { resourceKey } : {}),
      ...(parentId ? { parentId } : {}),
    });
  }
  return items;
}

/** The subset of the Picker API used here. */
interface PickerDocsView {
  setIncludeFolders(v: boolean): PickerDocsView;
  setSelectFolderEnabled(v: boolean): PickerDocsView;
  setMimeTypes(v: string): PickerDocsView;
  setEnableDrives(v: boolean): PickerDocsView;
}
interface PickerBuilder {
  setOAuthToken(t: string): PickerBuilder;
  setDeveloperKey(k: string): PickerBuilder;
  setAppId(id: string): PickerBuilder;
  setTitle(t: string): PickerBuilder;
  setOrigin(o: string): PickerBuilder;
  addView(v: PickerDocsView): PickerBuilder;
  enableFeature(f: string): PickerBuilder;
  setCallback(cb: (data: { action?: string; docs?: unknown[] }) => void): PickerBuilder;
  build(): { setVisible(v: boolean): void; dispose?(): void };
}
interface PickerNamespace {
  PickerBuilder: new () => PickerBuilder;
  DocsView: new (viewId: string) => PickerDocsView;
  ViewId: Record<PickerViewSpec["viewId"], string>;
  Feature: { MULTISELECT_ENABLED: string; SUPPORT_DRIVES: string };
  Action: { PICKED: string; CANCEL: string };
}

function pickerNamespace(): PickerNamespace | null {
  const google: unknown = Reflect.get(globalThis, "google");
  if (typeof google !== "object" || google === null) return null;
  const picker: unknown = Reflect.get(google, "picker");
  if (typeof picker !== "object" || picker === null || typeof Reflect.get(picker, "PickerBuilder") !== "function") return null;
  // Shape checked above: the Picker's own namespace, typed by the interface.
  return picker as PickerNamespace;
}

let pickerLoad: Promise<PickerNamespace> | null = null;

function loadPicker(): Promise<PickerNamespace> {
  pickerLoad ??= (async () => {
    await loadScriptOnce(GAPI_SCRIPT_URL);
    const gapi: unknown = Reflect.get(globalThis, "gapi");
    const load: unknown = typeof gapi === "object" && gapi !== null ? Reflect.get(gapi, "load") : undefined;
    if (typeof load !== "function") throw new Error("Google Picker didn't load.");
    await new Promise<void>((resolve, reject) =>
      Reflect.apply(load, gapi, ["picker", { callback: resolve, onerror: () => reject(new Error("Google Picker didn't load.")) }])
    );
    const ns = pickerNamespace();
    if (!ns) throw new Error("Google Picker didn't load.");
    return ns;
  })().catch((err: unknown) => {
    pickerLoad = null;
    throw err;
  });
  return pickerLoad;
}

export interface PickOptions {
  /** A Drive-scoped token from `googleSession.getAccessToken`. */
  token: string;
  /** Overrides the mode's default. */
  multiselect?: boolean;
}

/** Shows the Picker. Resolves with the picked items, or `null` when the user cancels. Browser-only. */
export async function pick(mode: PickMode, opts: PickOptions): Promise<PickedItem[] | null> {
  const config = getGoogleConfig();
  if (!config) throw new Error("Google isn't configured for this build.");
  const ns = await loadPicker();
  const spec = pickerSpec(mode);
  const view = new ns.DocsView(ns.ViewId[spec.viewId])
    .setIncludeFolders(spec.includeFolders)
    .setSelectFolderEnabled(spec.selectFolders)
    .setEnableDrives(spec.sharedDrives);
  if (spec.mimeTypes) view.setMimeTypes(spec.mimeTypes.join(","));

  return new Promise((resolve) => {
    let builder = new ns.PickerBuilder()
      .setOAuthToken(opts.token)
      .setDeveloperKey(config.apiKey)
      .setAppId(config.appId)
      .setTitle(spec.title)
      .setOrigin(window.location.origin)
      .addView(view)
      .setCallback((data) => {
        if (data.action === ns.Action.PICKED) resolve(toPickedItems(data.docs ?? []));
        else if (data.action === ns.Action.CANCEL) resolve(null);
      });
    if (spec.sharedDrives) builder = builder.enableFeature(ns.Feature.SUPPORT_DRIVES);
    if (opts.multiselect ?? spec.multiselect) builder = builder.enableFeature(ns.Feature.MULTISELECT_ENABLED);
    builder.build().setVisible(true);
  });
}
