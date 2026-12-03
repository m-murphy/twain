import { useMemo, useState } from "react";
import { FileUp } from "lucide-react";
import { isOriginAllowed } from "../../lib/csp/allowed";
import { expiryStatus, inspectPresignedUrl } from "../../lib/cloud/presignedUrl";
import { preflightPutUrl } from "../../lib/cloud/presignedPut";
import { parsePutManifest } from "../../lib/cloud/putManifest";
import type { PresignedPutChoice } from "../../lib/cloud/presignedPutExport";
import { mountDialog } from "../../lib/cloud/mountDialog";
import { formatBytes } from "../../lib/format";
import type { RunRecord } from "../../types";
import { Dialog } from "./Dialog";
import "../../sources/cloud/cloud.css";

type Mode = PresignedPutChoice["mode"];

const SOON_MS = 15 * 60 * 1000;
const MAX_ERRORS = 8;

function expiryText(expiry: number | undefined, now: number): { tone: "ok" | "warn" | "err" | ""; text: string } {
  const status = expiryStatus(expiry, now, { soonWithinMs: SOON_MS });
  if (status === "unknown" || expiry === undefined) return { tone: "", text: "No expiry in the URL" };
  if (status === "expired") return { tone: "err", text: `Expired ${new Date(expiry).toLocaleString()}` };
  const mins = Math.round((expiry - now) / 60000);
  const left = mins < 120 ? `${mins} min` : `${Math.round(mins / 60)} h`;
  return { tone: status === "soon" ? "warn" : "ok", text: `Expires in ${left}` };
}

function SingleUrlForm({ url, setUrl }: { url: string; setUrl(v: string): void }) {
  const now = Date.now();
  const trimmed = url.trim();
  const info = trimmed ? inspectPresignedUrl(trimmed) : null;
  const blocked = info?.host && /^https:/i.test(trimmed) ? preflightPutUrl(trimmed, "The upload URL", { isAllowed: (u) => isOriginAllowed(u) }) : null;
  const expiry = info ? expiryText(info.expiry, now) : null;
  return (
    <div className="field">
      <label htmlFor="xd-put-url">Presigned PUT URL</label>
      <input
        id="xd-put-url"
        className="bs-input"
        type="text"
        autoComplete="off"
        spellCheck={false}
        placeholder="https://bucket.s3.amazonaws.com/results/Plate7.zip?X-Amz-…"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        style={{ width: "100%", boxSizing: "border-box" }}
      />
      {info && (
        <div className="cloud-hint" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 4 }}>
          <span className="cloud-mono">{info.displayUrl}</span>
          {expiry && <span className={`pill ${expiry.tone}`}>{expiry.text}</span>}
        </div>
      )}
      {info && !info.host && <div className="alert-banner err">That isn't a valid URL.</div>}
      {info?.host && !/^https:/i.test(trimmed) && <div className="alert-banner err">Upload URLs must use https://.</div>}
      {blocked && blocked.code === "csp-blocked" && <div className="alert-banner err">{blocked.message}</div>}
      <div className="hint">twain builds the full-run ZIP and uploads it to this one URL.</div>
    </div>
  );
}

function ManifestForm({
  text,
  setText,
  setName,
}: {
  text: string;
  setText(v: string): void;
  setName(v: string): void;
}) {
  const parsed = useMemo(() => parsePutManifest(text), [text]);
  const now = Date.now();
  const expired = parsed.entries.filter((e) => expiryStatus(inspectPresignedUrl(e.url).expiry, now) === "expired");
  return (
    <div className="field">
      <label htmlFor="xd-put-manifest" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span>Manifest: file name → presigned PUT URL (TSV, CSV or JSON)</span>
        <label className="btn sm ghost" style={{ cursor: "pointer" }}>
          <FileUp size={12} /> Load file…
          <input
            type="file"
            accept=".tsv,.csv,.json,.txt,text/plain,application/json"
            style={{ display: "none" }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              void file.text().then((t) => {
                setText(t);
                setName(file.name);
              });
            }}
          />
        </label>
      </label>
      <textarea
        id="xd-put-manifest"
        className="cloud-textarea"
        spellCheck={false}
        placeholder={"file\turl\ncalls.tsv\thttps://…\nprovenance.json\thttps://…"}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setName("pasted manifest");
        }}
      />
      {text.trim() && (
        <div className="cloud-hint">
          {parsed.entries.length} URL{parsed.entries.length === 1 ? "" : "s"} read
          {expired.length > 0 ? ` · ${expired.length} expired (skipped)` : ""}
        </div>
      )}
      {parsed.errors.length > 0 && (
        <div className="alert-banner warn xd-notice">
          <div>
            {parsed.errors.length} row{parsed.errors.length === 1 ? "" : "s"} skipped
            <ul>
              {parsed.errors.slice(0, MAX_ERRORS).map((e) => (
                <li key={`${e.line}:${e.message}`}>
                  Line {e.line}: {e.message}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
      <div className="hint">
        Names match run files such as calls.tsv, provenance.json or evidence/S1.tpe1 (a leading run-name folder is ignored). Unmatched files and URLs are listed before upload.
      </div>
    </div>
  );
}

function ChooserBody({ run, close }: { run: RunRecord; close(choice: PresignedPutChoice | null): void }) {
  const [mode, setMode] = useState<Mode>("single");
  const [url, setUrl] = useState("");
  const [manifestText, setManifestText] = useState("");
  const [manifestName, setManifestName] = useState("pasted manifest");
  const [includeEvidence, setIncludeEvidence] = useState(false);

  const choice = useMemo((): PresignedPutChoice | null => {
    if (mode === "single") {
      const trimmed = url.trim();
      const info = inspectPresignedUrl(trimmed);
      if (!info.host || !/^https:/i.test(trimmed)) return null;
      if (preflightPutUrl(trimmed, "The upload URL", { isAllowed: (u) => isOriginAllowed(u) })) return null;
      return { mode, url: trimmed, includeEvidence };
    }
    const entries = parsePutManifest(manifestText).entries;
    return entries.length > 0 ? { mode, entries, manifestName, includeEvidence } : null;
  }, [mode, url, manifestText, manifestName, includeEvidence]);

  const footer = (
    <>
      <span className="xd-foot-note">The bucket's CORS rules must allow PUT from this page.</span>
      <button type="button" className="btn" onClick={() => close(null)}>
        Cancel
      </button>
      <button type="button" className="btn primary" disabled={!choice} onClick={() => choice && close(choice)}>
        Continue
      </button>
    </>
  );

  return (
    <Dialog title="Upload to presigned URL(s)" onDismiss={() => close(null)} footer={footer}>
      <div className="cloud-segmented" role="tablist" aria-label="Upload mode">
        {(
          [
            ["single", "One URL → run ZIP"],
            ["manifest", "Manifest → one URL per file"],
          ] as const
        ).map(([m, label]) => (
          <button key={m} type="button" role="tab" aria-selected={mode === m} className={mode === m ? "active" : ""} onClick={() => setMode(m)}>
            {label}
          </button>
        ))}
      </div>
      {mode === "single" ? (
        <SingleUrlForm url={url} setUrl={setUrl} />
      ) : (
        <ManifestForm text={manifestText} setText={setManifestText} setName={setManifestName} />
      )}
      <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 12.5 }}>
        <input
          type="checkbox"
          checked={includeEvidence}
          disabled={!run.hasEvidenceCache}
          onChange={(e) => setIncludeEvidence(e.target.checked)}
        />
        Include Pass-1 evidence (.tpe1)
        <span className="cloud-hint">
          {run.hasEvidenceCache
            ? run.evidenceBytes
              ? `· ${formatBytes(run.evidenceBytes)}`
              : ""
            : "· not cached for this run"}
        </span>
      </label>
    </Dialog>
  );
}

/** Asks for one presigned PUT URL or a PUT manifest. Resolves `null` when cancelled. */
export function choosePresignedPutTarget(run: RunRecord): Promise<PresignedPutChoice | null> {
  return mountDialog<PresignedPutChoice | null>((close) => <ChooserBody run={run} close={close} />);
}
