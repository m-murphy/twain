/**
 * Export to presigned PUT URL(s), with no credentials. One URL receives the full-run ZIP; a
 * manifest (file name → PUT URL) receives one file per URL. The destination plug-in file
 * (`export/destinations/presigned.ts`) wires this to the real dialogs; tests inject a headless UI
 * and `fetch`.
 *
 * The signed URLs live only in the chosen destination object (memory). Receipts, notices and
 * errors carry host/path only.
 */
import { abortError } from "../abort";
import { isOriginAllowed } from "../csp/allowed";
import type { ExportDestinationPlugin } from "../export/destinationRegistry";
import type { RunExportEntry } from "../export/bundle";
import { formatBytes } from "../format";
import { buildZipBlob, type ZipEntry } from "../zip";
import type { ExportReceipt, RunRecord } from "../../types";
import type { ExportFileOption, ExportNotice, ExportTransferUi } from "./exportTransfer";
import { expiryStatus, inspectPresignedUrl } from "./presignedUrl";
import { preflightPutUrl, putToPresignedUrl, type PresignedPutDeps } from "./presignedPut";
import { matchPutManifest, type PutManifestEntry } from "./putManifest";
import { createTransferSession, summariseTransfers, type TransferItem, type TransferSession } from "./transferSession";

export type PresignedPutChoice =
  | { mode: "single"; url: string; includeEvidence: boolean }
  | { mode: "manifest"; entries: PutManifestEntry[]; manifestName: string; includeEvidence: boolean };

export interface PresignedPutUi {
  /** Asks for the URL or manifest; `null` means cancelled. */
  choose(run: RunRecord): Promise<PresignedPutChoice | null>;
  transfer: ExportTransferUi;
}

export interface PresignedPutDestinationDeps {
  ui: PresignedPutUi;
  fetch?: typeof fetch;
  isAllowed?: (url: string) => boolean;
  now?: () => number;
}

/** Warn when a URL expires within this window: uploads may still be running then. */
const EXPIRES_SOON_MS = 15 * 60 * 1000;

const withoutScheme = (displayUrl: string) => displayUrl.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function toBlob(data: Uint8Array, type = ""): Blob {
  return new Blob([data as BlobPart], type ? { type } : {});
}

function hostsLabel(urls: readonly string[]): string {
  const hosts = [...new Set(urls.map((u) => inspectPresignedUrl(u).host))];
  return hosts.length === 1 ? hosts[0]! : `${hosts.length} hosts`;
}

function expiringSoonNotice(urls: Array<{ label: string; url: string }>, now: number): ExportNotice | null {
  const soon = urls.filter((u) => expiryStatus(inspectPresignedUrl(u.url).expiry, now, { soonWithinMs: EXPIRES_SOON_MS }) === "soon");
  if (soon.length === 0) return null;
  return {
    id: "expires-soon",
    tone: "warn",
    title: `${plural(soon.length, "upload URL")} expire${soon.length === 1 ? "s" : ""} within 15 minutes; start the upload now or ask for fresh links.`,
    items: soon.map((u) => u.label),
  };
}

export function manifestNamesEvidence(entries: readonly PutManifestEntry[]): boolean {
  return entries.some((e) => /\.tpe1$/i.test(e.file));
}

function receiptBase(bundle: RunExportEntry[], label: string, files: ExportReceipt["files"], partial: boolean): ExportReceipt {
  const okPaths = new Set(files.filter((f) => f.ok).map((f) => f.path));
  return {
    provider: "presigned",
    destinationId: "presigned",
    destinationLabel: label,
    exportedAt: new Date().toISOString(),
    includedEvidence: bundle.some((e) => e.category === "evidence" && okPaths.has(e.relativePath)),
    files,
    partial,
  };
}

export function createPresignedPutDestination(deps: PresignedPutDestinationDeps): ExportDestinationPlugin<PresignedPutChoice> {
  const now = deps.now ?? Date.now;
  const putDeps = (signal: AbortSignal): PresignedPutDeps => ({
    fetch: deps.fetch,
    isAllowed: deps.isAllowed ?? ((url) => isOriginAllowed(url)),
    now,
    signal,
  });
  const preflight = (url: string, subject: string) =>
    preflightPutUrl(url, subject, { isAllowed: deps.isAllowed ?? ((u) => isOriginAllowed(u)), now });

  /** Runs the dialog and turns a session that never started (or a cancel) into an abort. */
  async function runTransfer(
    request: Parameters<ExportTransferUi>[0],
    ctx: { signal: AbortSignal; onProgress: (p: { done: number; total: number; path: string }) => void }
  ): Promise<TransferSession> {
    const session = await deps.ui.transfer({
      ...request,
      createSession(paths) {
        const s = request.createSession(paths);
        const onAbort = () => s.cancel();
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        s.subscribe(() => {
          const sum = summariseTransfers(s.items());
          const active = s.items().find((i) => i.status === "active");
          ctx.onProgress({ done: sum.done + sum.failed, total: sum.total, path: active?.label ?? "" });
        });
        return s;
      },
    });
    if (!session || session.items().every((i) => i.attempts === 0)) throw abortError("Export cancelled");
    return session;
  }

  async function exportSingle(
    bundle: RunExportEntry[],
    choice: Extract<PresignedPutChoice, { mode: "single" }>,
    run: RunRecord,
    ctx: Parameters<ExportDestinationPlugin<PresignedPutChoice>["export"]>[2]
  ): Promise<ExportReceipt> {
    const zipName = `${run.name}_twain_results.zip`;
    const blocked = preflight(choice.url, "The upload URL");
    if (blocked) throw new Error(blocked.message);
    const info = inspectPresignedUrl(choice.url);
    const label = withoutScheme(info.displayUrl);
    const byPath = new Map(bundle.map((e) => [e.relativePath, e]));
    const readBytes = new Map<string, number>();
    let selection: RunExportEntry[] = [];
    let cached: { key: string; blob: Blob } | null = null;

    const notices = [expiringSoonNotice([{ label, url: choice.url }], now())].filter((n): n is ExportNotice => n !== null);
    const session = await runTransfer(
      {
        title: "Upload run ZIP to a presigned URL",
        destinationLabel: label,
        files: bundle.map((e) => ({ path: e.relativePath, size: e.size, category: e.category, selected: true })),
        notices,
        corsAccess: "read-write",
        actionLabel: "Upload ZIP",
        createSession(paths) {
          selection = paths.flatMap((p) => byPath.get(p) ?? []);
          const known = selection.every((e) => e.size !== null);
          const item: TransferItem = {
            id: "zip",
            label: zipName,
            bytes: known ? selection.reduce((n, e) => n + (e.size ?? 0), 0) : null,
          };
          return createTransferSession([item], async (_item, { signal, report }) => {
            const key = selection.map((e) => e.relativePath).join("\n");
            if (cached?.key !== key) {
              const entries: ZipEntry[] = [];
              for (const [i, entry] of selection.entries()) {
                signal.throwIfAborted();
                report(`Reading ${entry.relativePath} (${i + 1}/${selection.length})`);
                const data = await entry.read();
                readBytes.set(entry.relativePath, data.byteLength);
                entries.push({ name: `${run.name}/${entry.relativePath}`, data });
              }
              cached = { key, blob: buildZipBlob(entries) };
            }
            report(`Uploading ${formatBytes(cached.blob.size)}`);
            return putToPresignedUrl(choice.url, cached.blob, { subject: zipName, contentType: "application/zip" }, putDeps(signal));
          });
        },
      },
      ctx
    );

    const zip = session.items()[0]!;
    if (zip.status !== "done") throw new Error(zip.error ?? `${zipName}: upload failed`);
    ctx.notify(`Uploaded ${zipName} (${formatBytes(zip.bytesSent ?? 0)}) to ${info.host}`);
    return receiptBase(
      bundle,
      label,
      selection.map((e) => ({ path: e.relativePath, bytes: readBytes.get(e.relativePath) ?? 0, ok: true })),
      false
    );
  }

  async function exportManifest(
    bundle: RunExportEntry[],
    choice: Extract<PresignedPutChoice, { mode: "manifest" }>,
    run: RunRecord,
    ctx: Parameters<ExportDestinationPlugin<PresignedPutChoice>["export"]>[2]
  ): Promise<ExportReceipt> {
    const match = matchPutManifest(
      bundle.map((e) => e.relativePath),
      choice.entries,
      { runName: run.name }
    );
    if (match.matched.length === 0) {
      throw new Error(
        `None of the ${plural(choice.entries.length, "entry")} in ${choice.manifestName} names a file in this run's export. ` +
          "Use names such as calls.tsv or provenance.json."
      );
    }
    const byPath = new Map(bundle.map((e) => [e.relativePath, e]));
    const urlFor = new Map(match.matched.map((m) => [m.path, m.entry]));
    const blocked = new Map(
      match.matched.flatMap((m) => {
        const d = preflight(m.entry.url, m.path);
        return d ? [[m.path, d] as const] : [];
      })
    );
    if (blocked.size === match.matched.length) throw new Error([...blocked.values()][0]!.message);

    const files: ExportFileOption[] = match.matched.map(({ path }) => {
      const entry = byPath.get(path)!;
      const d = blocked.get(path);
      const option: ExportFileOption = { path, size: entry.size, category: entry.category, selected: !d };
      if (d) option.disabledReason = d.code === "expired" ? "Upload URL expired" : d.title;
      return option;
    });
    const notices: ExportNotice[] = [];
    if (match.unmatchedFiles.length > 0) {
      notices.push({
        id: "unmatched-files",
        tone: "info",
        title: `${plural(match.unmatchedFiles.length, "run file")} ha${match.unmatchedFiles.length === 1 ? "s" : "ve"} no URL in ${choice.manifestName} and won't be uploaded.`,
        items: match.unmatchedFiles,
      });
    }
    if (match.unmatchedEntries.length > 0) {
      notices.push({
        id: "unmatched-urls",
        tone: "warn",
        title: `${plural(match.unmatchedEntries.length, "URL")} in ${choice.manifestName} match${match.unmatchedEntries.length === 1 ? "es" : ""} no run file.`,
        items: match.unmatchedEntries.map((e) => `${e.file} → ${e.displayUrl}`),
      });
    }
    const soon = expiringSoonNotice(
      match.matched.filter((m) => !blocked.has(m.path)).map((m) => ({ label: m.path, url: m.entry.url })),
      now()
    );
    if (soon) notices.push(soon);

    const label = `${plural(match.matched.length, "presigned URL")} (${choice.manifestName})`;
    const session = await runTransfer(
      {
        title: "Upload run files to presigned URLs",
        destinationLabel: label,
        files,
        notices,
        corsAccess: "read-write",
        actionLabel: "Upload files",
        createSession(paths) {
          const items = paths.flatMap((path) => {
            const entry = byPath.get(path);
            return entry && urlFor.has(path) && !blocked.has(path) ? [{ id: path, label: path, bytes: entry.size, entry }] : [];
          });
          return createTransferSession(items, async (item, { signal, report }) => {
            report("Reading");
            const data = await item.entry.read();
            signal.throwIfAborted();
            report(`Uploading ${formatBytes(data.byteLength)}`);
            const target = urlFor.get(item.id)!;
            const contentType = target.contentType ?? item.entry.contentType;
            return putToPresignedUrl(target.url, toBlob(data), { subject: item.id, contentType }, putDeps(signal));
          });
        },
      },
      ctx
    );

    const attempted = session.items().filter((i) => i.attempts > 0);
    const sum = summariseTransfers(attempted);
    if (sum.done === 0) throw new Error(attempted.find((i) => i.error)?.error ?? "Nothing was uploaded");
    const where = hostsLabel(attempted.map((i) => urlFor.get(i.id)!.url));
    ctx.notify(
      sum.failed === 0
        ? `Uploaded ${plural(sum.done, "file")} to ${where}`
        : `Uploaded ${sum.done} of ${plural(attempted.length, "file")} to ${where}; ${sum.failed} failed`
    );
    return receiptBase(
      bundle,
      label,
      attempted.map((i) => ({ path: i.id, bytes: i.status === "done" ? (i.bytesSent ?? 0) : 0, ok: i.status === "done" })),
      sum.failed > 0
    );
  }

  return {
    id: "presigned",
    label: "Presigned upload URL(s)…",
    order: 20,
    description:
      "Upload to presigned PUT URLs from your sequencing core or bucket owner: one URL receives the full-run ZIP, or a manifest maps each file name to its own URL. No credentials needed.",
    available: () => true,
    choose: (run) => deps.ui.choose(run),
    bundleOptions: (_run, choice) => ({
      files: "all",
      includeEvidence: choice.includeEvidence || (choice.mode === "manifest" && manifestNamesEvidence(choice.entries)),
      includeManifest: true,
    }),
    export(bundle, choice, ctx) {
      return choice.mode === "single"
        ? exportSingle(bundle, choice, ctx.run, ctx)
        : exportManifest(bundle, choice, ctx.run, ctx);
    },
  };
}
