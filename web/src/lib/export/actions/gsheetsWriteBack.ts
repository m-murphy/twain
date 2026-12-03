import { SheetsWriteBackDialog } from "../../../components/google/SheetsWriteBackDialog";
import { isGoogleConfigured } from "../../google/config";
import { hasSheetsSource } from "../../google/runWriteBack";
import type { RunActionPlugin } from "../runActionRegistry";

const gsheetsWriteBack: RunActionPlugin = {
  id: "gsheets-writeback",
  label: "Write QC status to Google Sheet…",
  order: 10,
  description:
    "Writes each sample's QC status under your active profile into twain_* columns of the Google Sheet this run's sample sheet came from (plate maps get a twain_qc tab). Shows a preview first.",
  available: (run) => run.status === "completed" && isGoogleConfigured() && hasSheetsSource(run),
  component: SheetsWriteBackDialog,
};

export default gsheetsWriteBack;
