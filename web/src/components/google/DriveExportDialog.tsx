/**
 * Options dialog for the `gdrive` export destination: connect, pick the parent folder (shared
 * drives included), choose "All outputs" and whether to include Pass-1 evidence, then confirm.
 */
import { useState } from "react";
import { FolderOpen, Loader2 } from "lucide-react";
import type { ExportDialogProps } from "../../lib/export/destinationRegistry";
import { describeGoogleError } from "../../lib/google/errors";
import { driveEvidenceOption, driveExportFolderName, type DriveExportChoice } from "../../lib/google/driveExport";
import { pick, type PickedItem } from "../../lib/google/picker";
import { googleAccessToken, TRANSFER_TOKEN_VALIDITY_SECONDS } from "../../lib/google/restDeps";
import { GoogleConnect } from "./GoogleConnect";

export function DriveExportDialog({ run, onDone }: ExportDialogProps<DriveExportChoice>) {
  const [folder, setFolder] = useState<PickedItem | null>(null);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [allOutputs, setAllOutputs] = useState(false);
  const [includeEvidence, setIncludeEvidence] = useState(false);
  const evidence = driveEvidenceOption(run);

  const handlePick = async () => {
    setPicking(true);
    setError(null);
    try {
      const token = await googleAccessToken(TRANSFER_TOKEN_VALIDITY_SECONDS);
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
    onDone({
      folderId: folder.id,
      folderName: folder.name,
      files: allOutputs ? "all" : "compact",
      includeEvidence: evidence.available && includeEvidence,
    });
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
              <label style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
                <input type="checkbox" checked={allOutputs} onChange={(e) => setAllOutputs(e.target.checked)} />
                <span>
                  All outputs
                  <span style={{ display: "block", color: "var(--fg-2)" }}>
                    Every file the run saved, not only the compact set.
                  </span>
                </span>
              </label>
              <label
                style={{ display: "flex", alignItems: "flex-start", gap: 8, opacity: evidence.available ? 1 : 0.6 }}
                title={evidence.available ? undefined : evidence.reason}
              >
                <input
                  type="checkbox"
                  checked={evidence.available && includeEvidence}
                  disabled={!evidence.available}
                  onChange={(e) => setIncludeEvidence(e.target.checked)}
                />
                <span>
                  Include Pass-1 evidence for re-calling on another device
                  {evidence.available && ` (${evidence.sizeLabel})`}
                  <span style={{ display: "block", color: "var(--fg-2)" }}>
                    {evidence.available
                      ? "Adds calibration.tsv and each sample's .tpe1 file in an evidence folder."
                      : evidence.reason}
                  </span>
                </span>
              </label>
              {folder && (
                <div style={{ color: "var(--fg-2)", lineHeight: 1.5 }}>
                  twain creates <code>{driveExportFolderName(run.name, new Date())}</code> inside it with{" "}
                  {allOutputs
                    ? "every saved output, qc_summary.tsv"
                    : "calls.tsv, allele_data.txt, allele_data_collapsed.txt, qc_summary.tsv, provenance.json, db_bundle.tsv"}
                  {evidence.available && includeEvidence ? ", the Pass-1 evidence" : ""} and the twain_run.json
                  manifest.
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
