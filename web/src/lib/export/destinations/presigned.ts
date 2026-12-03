import { createPresignedPutDestination } from "../../cloud/presignedPutExport";
import { choosePresignedPutTarget } from "../../../components/export/PresignedPutChooser";
import { showExportTransferDialog } from "../../../components/export/ExportTransferDialog";

/** Export to presigned PUT URL(s): one URL for the run ZIP, or a manifest of per-file URLs. */
export default createPresignedPutDestination({
  ui: { choose: choosePresignedPutTarget, transfer: showExportTransferDialog },
});
