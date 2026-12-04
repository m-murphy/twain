import { discoverPlugins } from "../discoverPlugins";
import type { ExportDestinationPlugin } from "./runExportDestination";

export {
  latestReceiptsByProvider,
  runExportDestination,
  type ExportContext,
  type ExportDestinationPlugin,
  type ExportDialogProps,
  type ExportFileProgress,
  type ExportFileState,
  type ExportProgress,
  type RunExportRequest,
} from "./runExportDestination";

const modules = import.meta.glob<{ default?: ExportDestinationPlugin<unknown> }>("./destinations/*.ts", {
  eager: true,
});

const DESTINATIONS: ExportDestinationPlugin<unknown>[] = discoverPlugins(modules, (d) => d.id, "export destination")
  .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));

export function listExportDestinations(): ExportDestinationPlugin<unknown>[] {
  return DESTINATIONS;
}
