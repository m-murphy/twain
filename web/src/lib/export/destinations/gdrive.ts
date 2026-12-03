import { DriveExportDialog } from "../../../components/google/DriveExportDialog";
import { isGoogleConfigured } from "../../google/config";
import { uploadBundleToDrive, type DriveExportChoice } from "../../google/driveExport";
import { pick, type PickedItem } from "../../google/picker";
import type { GoogleRestDeps } from "../../google/rest/drive";
import { googleSession } from "../../google/session";
import type { ExportDestinationPlugin } from "../destinationRegistry";

export {
  driveEvidenceOption,
  driveExportFolderName,
  type DriveEvidenceOption,
  type DriveExportChoice,
} from "../../google/driveExport";

export interface GDriveDestinationDeps {
  /** Built per export, so nothing touches the session or `fetch` at import. */
  rest(): GoogleRestDeps;
  /** Folder picker for `choose()` (Run Detail normally uses the dialog instead). */
  pickFolder(): Promise<PickedItem | null>;
  now?(): Date;
}

export function createGDriveDestination(deps: GDriveDestinationDeps): ExportDestinationPlugin<DriveExportChoice> {
  return {
    id: "gdrive",
    label: "Save to Google Drive…",
    order: 20,
    description:
      "Uploads the compact outputs (calls, allele data, qc_summary.tsv under your active QC profile, provenance, db_bundle) and the twain_run.json manifest into a new dated folder in Google Drive. Optionally adds every saved output and the Pass-1 evidence for re-calling elsewhere.",
    available: (run) => run.status === "completed" && isGoogleConfigured(),
    dialog: DriveExportDialog,
    async choose() {
      const folder = await deps.pickFolder();
      return folder ? { folderId: folder.id, folderName: folder.name, files: "compact", includeEvidence: false } : null;
    },
    bundleOptions: (_run, choice) => ({ files: choice.files, includeEvidence: choice.includeEvidence, includeManifest: true }),
    export: (bundle, choice, ctx) =>
      uploadBundleToDrive(bundle, choice, ctx, { rest: deps.rest(), now: deps.now?.() ?? new Date() }),
  };
}

/** Token for the Drive REST calls; long enough for a large upload to finish. */
const getDriveToken = () => googleSession.getAccessToken({ minValiditySeconds: 300 });

const gdriveDestination = createGDriveDestination({
  rest: () => ({ fetch: (input, init) => fetch(input, init), getToken: getDriveToken }),
  pickFolder: async () => (await pick("folder", { token: await getDriveToken() }))?.[0] ?? null,
});

export default gdriveDestination;
