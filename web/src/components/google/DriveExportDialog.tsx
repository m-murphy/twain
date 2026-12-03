/**
 * Options dialog for the `gdrive` export destination: connect, pick the parent folder (shared
 * drives included), then confirm. Ticket 10 adds the evidence checkbox and "All outputs" toggle
 * to the options block.
 */
import { useState } from "react";
import { FolderOpen, Loader2 } from "lucide-react";
import type { ExportDialogProps } from "../../lib/export/destinationRegistry";
import { describeGoogleError } from "../../lib/google/errors";
import { driveExportFolderName, type DriveExportChoice } from "../../lib/google/driveExport";
import { pick, type PickedItem } from "../../lib/google/picker";
import { googleSession } from "../../lib/google/session";
import { GoogleConnect } from "./GoogleConnect";

export function DriveExportDialog({ run, onDone }: ExportDialogProps<DriveExportChoice>) {
  const [folder, setFolder] = useState<PickedItem | null>(null);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handlePick = async () => {
    setPicking(true);
    setError(null);
    try {
      const token = await googleSession.getAccessToken({ minValiditySeconds: 300 });
      const picked = await pick("folder", { token });
      if (picked?.[0]) setFolder(picked[0]);
    } catch (err) {
      setError(describeGoogleError(err));
    } finally {
      setPicking(false);
    }
  };

  const handleSave = () => {
    if (!folder) return;
    onDone({ folderId: folder.id, folderName: folder.name, files: "compact", includeEvidence: false });
  };

  return (
    <div className="modal-backdrop" role="presentation" onClick={() => onDone(null)}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="drive-export-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="card-head">
          <span id="drive-export-title" className="card-title">
            Save to Google Drive
          </span>
        </div>
        <GoogleConnect
          title="Connect Google Drive"
          description="twain uploads the run's outputs into a new folder you choose. It can only see folders you pick and files it creates."
        >
          {() => (
            <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 12.5 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <button type="button" className="btn sm" onClick={() => void handlePick()} disabled={picking}>
                  {picking ? <Loader2 size={12} className="spin" /> : <FolderOpen size={12} />}
                  {folder ? "Change folder…" : "Choose folder…"}
                </button>
                {folder && <strong style={{ overflowWrap: "anywhere" }}>{folder.name}</strong>}
              </div>
              {folder && (
                <div style={{ color: "var(--fg-2)", lineHeight: 1.5 }}>
                  twain creates <code>{driveExportFolderName(run.name, new Date())}</code> inside it with calls.tsv,
                  allele_data.txt, allele_data_collapsed.txt, qc_summary.tsv, provenance.json, db_bundle.tsv and the
                  twain_run.json manifest.
                </div>
              )}
              {error && <div className="alert-banner err">{error}</div>}
            </div>
          )}
        </GoogleConnect>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button type="button" className="btn sm ghost" onClick={() => onDone(null)}>
            Cancel
          </button>
          <button type="button" className="btn sm primary" onClick={handleSave} disabled={!folder}>
            Save to Drive
          </button>
        </div>
      </div>
    </div>
  );
}
