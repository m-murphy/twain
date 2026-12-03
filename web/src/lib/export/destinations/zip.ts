import { formatBytes } from "../../format";
import { buildZipBlob, type ZipEntry } from "../../zip";
import type { ExportDestinationPlugin } from "../destinationRegistry";

interface ZipDestination {
  runName: string;
}

const zipDownload: ExportDestinationPlugin<ZipDestination> = {
  id: "zip",
  label: "Full Run Bundle (.zip)",
  order: 0,
  description:
    "ZIP archive of all raw output files below plus qc_summary.tsv (evaluated with your active QC profile) and the twain_run.json manifest.",
  available: () => true,
  choose: (run) => ({ runName: run.name }),
  bundleOptions: () => ({ files: "all", includeEvidence: false, includeManifest: true }),
  async export(bundle, { runName }, ctx) {
    ctx.notify("Assembling ZIP bundle from OPFS…");
    const entries: ZipEntry[] = [];
    const files = [];
    try {
      for (const [i, entry] of bundle.entries()) {
        ctx.signal.throwIfAborted();
        ctx.onProgress({ done: i, total: bundle.length, path: entry.relativePath });
        const data = await entry.read();
        entries.push({ name: `${runName}/${entry.relativePath}`, data });
        files.push({ path: entry.relativePath, bytes: data.byteLength, ok: true });
      }
    } catch (err) {
      throw err instanceof Error ? err : new Error("ZIP export failed");
    }
    ctx.onProgress({ done: bundle.length, total: bundle.length, path: "" });
    const fileName = `${runName}_twain_results.zip`;
    const blob = buildZipBlob(entries);
    ctx.download(blob, fileName);
    ctx.notify(`Exported ${fileName} (${formatBytes(blob.size)})`);
    return {
      provider: "zip",
      destinationId: "zip",
      destinationLabel: fileName,
      exportedAt: new Date().toISOString(),
      includedEvidence: bundle.some((e) => e.category === "evidence"),
      files,
      partial: false,
    };
  },
};

export default zipDownload;
