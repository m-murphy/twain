import { useState } from "react";
import { CloudDownload } from "lucide-react";
import type { FastqSourceTab, FastqSourceTabProps } from "../sourceTab";
import { cloudStorageModes } from "../cloud/cloudModes";
import "../cloud/cloud.css";

/** "Cloud storage" source tab: a switcher over the mode plug-ins in `src/sources/cloud/modes/`. */
function CloudStorageSourceTab(props: FastqSourceTabProps) {
  const [modeId, setModeId] = useState(() => cloudStorageModes[0]?.id ?? "");
  const mode = cloudStorageModes.find((m) => m.id === modeId) ?? cloudStorageModes[0];
  if (!mode) return null;
  const Mode = mode.component;
  return (
    <div className="cloud-tab">
      {cloudStorageModes.length > 1 && (
        <div className="cloud-segmented" role="tablist" aria-label="Cloud storage mode">
          {cloudStorageModes.map((m) => (
            <button
              key={m.id}
              type="button"
              role="tab"
              aria-selected={m.id === mode.id}
              className={m.id === mode.id ? "active" : ""}
              onClick={() => setModeId(m.id)}
            >
              {m.label}
            </button>
          ))}
        </div>
      )}
      <Mode key={mode.id} {...props} />
    </div>
  );
}

const tab: FastqSourceTab = {
  id: "cloud",
  label: "Cloud storage",
  icon: CloudDownload,
  order: 30,
  available: () => cloudStorageModes.length > 0,
  component: CloudStorageSourceTab,
};

export default tab;
