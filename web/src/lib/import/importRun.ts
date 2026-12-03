/**
 * Provider-neutral run import: read and check `twain_run.json`, copy every listed file into OPFS
 * (outputs gzipped, `.tpe1` into the evidence area) while hashing it, validate against the
 * manifest, then save a reconstructed run record. Storage writes come first and the record last;
 * any failure deletes the new run's OPFS files, so a failed import leaves nothing behind.
 */
import type { ExportProvider } from "../../types";

/** An export's files, addressed by their path inside the export (`calls.tsv`, `evidence/S1.tpe1`). */
export interface RunImportSource {
  provider: ExportProvider;
  /** Secret-free locator recorded on `importedFrom` (for Drive, the folder ID). */
  locator: string;
  paths: ReadonlySet<string>;
  read(path: string, signal?: AbortSignal): Promise<Uint8Array>;
}
