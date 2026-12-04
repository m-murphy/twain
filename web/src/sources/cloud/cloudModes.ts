/** Discovers Cloud storage mode plug-ins from `./modes/*.tsx` at build time. */
import { assertUniquePluginIds, discoverPlugins } from "../../lib/discoverPlugins";
import type { CloudStorageMode } from "./cloudMode";

const LABEL = "cloud storage mode";

export function buildCloudModeList(modes: readonly CloudStorageMode[]): CloudStorageMode[] {
  assertUniquePluginIds(modes, (m) => m.id, LABEL);
  return modes.filter((m) => m.available()).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

const modules = import.meta.glob<{ default?: CloudStorageMode }>("./modes/*.tsx", { eager: true });

export const cloudStorageModes: CloudStorageMode[] = buildCloudModeList(discoverPlugins(modules, (m) => m.id, LABEL));
