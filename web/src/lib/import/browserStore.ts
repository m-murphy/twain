/** The app's `RunImportStore`: outputs and evidence in OPFS, the record in IndexedDB. */
import { saveRun } from "../../storage/db";
import { deleteRunEvidence, deleteRunFiles, writeEvidenceBlob, writeRunOutputText } from "../../storage/opfs";
import type { RunImportStore } from "./importRun";

export const browserRunImportStore: RunImportStore = {
  async writeOutput(runId, fileName, bytes) {
    // Run outputs are text files; OPFS keeps them gzipped like a locally produced run's.
    const { compressedBytes } = await writeRunOutputText(runId, fileName, new TextDecoder().decode(bytes));
    return { compressedBytes };
  },
  async writeEvidence(runId, sample, bytes) {
    await writeEvidenceBlob(runId, sample, bytes);
  },
  deleteRunEvidence,
  deleteRunFiles,
  saveRun,
};
