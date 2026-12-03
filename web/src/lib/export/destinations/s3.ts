import { createS3ExportDestination } from "../../s3/export";
import { chooseS3ExportTarget } from "../../../components/export/S3ExportChooser";
import { showExportTransferDialog } from "../../../components/export/ExportTransferDialog";

/** Export run files to a prefix in a connected S3-compatible bucket. */
export default createS3ExportDestination({
  ui: { choose: chooseS3ExportTarget, transfer: showExportTransferDialog },
});
