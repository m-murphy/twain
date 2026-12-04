import { useState } from "react";
import { Database, Repeat } from "lucide-react";
import { mountDialog } from "../../lib/cloud/mountDialog";
import { formatBytes } from "../../lib/format";
import { describeConnection, s3ConnectionProfiles, type S3ConnectionProfile } from "../../lib/s3/connectionProfiles";
import type { S3SessionStatus } from "../../lib/s3/credentialSession";
import { defaultExportPrefix, normalizeExportPrefix, type S3ExportChoice } from "../../lib/s3/export";
import { S3ConnectCard } from "../../sources/cloud/S3ConnectCard";
import { useS3SessionStatus } from "../../sources/cloud/useS3Session";
import type { RunRecord } from "../../types";
import { Dialog } from "./Dialog";
import "../../sources/cloud/cloud.css";
import "../../sources/cloud/s3.css";

function defaultPrefixFor(run: RunRecord, profile: S3ConnectionProfile | undefined): string | null {
  if (!profile) return null;
  try {
    return defaultExportPrefix(run, { bucket: profile.connection.bucket, endpointHost: describeConnection(profile.connection).endpointHost });
  } catch {
    return null;
  }
}

/** The saved connection the run's FASTQs came from, else the most recently used one. */
function initialProfile(run: RunRecord): S3ConnectionProfile | undefined {
  const profiles = s3ConnectionProfiles.list();
  return profiles.find((p) => defaultPrefixFor(run, p) !== null) ?? profiles[0];
}

function reconnectNotice(status: S3SessionStatus): string {
  if (status.state === "expired") return "These credentials have expired. Enter fresh keys to export.";
  if (status.state === "needs-reconnect") {
    return status.reason === "expired"
      ? "The storage provider says these credentials have expired. Enter fresh keys to export."
      : "The storage provider rejected these keys. Check them and reconnect.";
  }
  return "Enter keys that can write to the bucket. They stay in this tab.";
}

function ChooserBody({ run, close }: { run: RunRecord; close(choice: S3ExportChoice | null): void }) {
  const [profile, setProfile] = useState<S3ConnectionProfile | undefined>(() => initialProfile(run));
  const [changing, setChanging] = useState(false);
  const derived = defaultPrefixFor(run, profile);
  const [prefixInput, setPrefixInput] = useState(derived ?? "");
  const [touched, setTouched] = useState(false);
  const [includeEvidence, setIncludeEvidence] = useState(false);
  const status = useS3SessionStatus(profile?.id);
  const live = status.state === "connected" || status.state === "expiring-soon";

  const applyDefaultPrefix = (next: S3ConnectionProfile | undefined) => {
    const d = defaultPrefixFor(run, next);
    if (d !== null || !touched) setPrefixInput(d ?? "");
  };

  if (!profile || !live || changing) {
    return (
      <Dialog title="Export to an S3-compatible bucket" onDismiss={() => close(null)} width={680}>
        <S3ConnectCard
          key={profile?.id ?? "new"}
          profile={changing ? undefined : profile}
          notice={changing ? undefined : reconnectNotice(status)}
          onCancel={changing && live ? () => setChanging(false) : () => close(null)}
          onConnected={(connectionId) => {
            const next = s3ConnectionProfiles.get(connectionId);
            setProfile(next);
            applyDefaultPrefix(next);
            setChanging(false);
          }}
        />
      </Dialog>
    );
  }

  const { bucket } = profile.connection;
  const parsed = normalizeExportPrefix(prefixInput, bucket);
  const showError = !parsed.ok && (touched || prefixInput !== "");
  const choice: S3ExportChoice | null = parsed.ok ? { connectionId: profile.id, prefix: parsed.prefix, includeEvidence } : null;

  const footer = (
    <>
      <span className="xd-foot-note">The bucket's CORS rules must allow PUT from this page.</span>
      <button type="button" className="btn" onClick={() => close(null)}>
        Cancel
      </button>
      <button type="button" className="btn primary" disabled={!choice} onClick={() => choice && close(choice)}>
        Next
      </button>
    </>
  );

  return (
    <Dialog title="Export to an S3-compatible bucket" onDismiss={() => close(null)} footer={footer}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Database size={15} style={{ color: "var(--brand)" }} />
        <span className="cloud-mono">s3://{bucket}/</span>
        {status.state === "expiring-soon" && <span className="pill warn">Keys expire soon</span>}
        <button type="button" className="btn sm ghost" style={{ marginLeft: "auto" }} onClick={() => setChanging(true)}>
          <Repeat size={12} /> Use a different bucket
        </button>
      </div>
      <div className="field">
        <label htmlFor="xd-s3-prefix">Destination prefix</label>
        <input
          id="xd-s3-prefix"
          className="bs-input"
          type="text"
          autoComplete="off"
          spellCheck={false}
          placeholder="results/Plate7/"
          value={prefixInput}
          onChange={(e) => {
            setTouched(true);
            setPrefixInput(e.target.value);
          }}
          style={{ width: "100%", boxSizing: "border-box" }}
        />
        {showError && !parsed.ok && <div className="alert-banner err">{parsed.error}</div>}
        <div className="hint">
          {derived !== null && prefixInput === derived
            ? "Next to the folder this run's FASTQs came from."
            : "A folder in the bucket. Files keep their run-export names under it."}
          {choice && (
            <>
              {" "}
              Files go to <span className="cloud-mono">s3://{bucket}/{choice.prefix}</span>.
            </>
          )}
        </div>
      </div>
      {run.hasEvidenceCache && (
        <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 12.5 }}>
          <input type="checkbox" checked={includeEvidence} onChange={(e) => setIncludeEvidence(e.target.checked)} />
          Include Pass-1 evidence (.tpe1)
          {run.evidenceBytes ? <span className="cloud-hint">· {formatBytes(run.evidenceBytes)}</span> : null}
        </label>
      )}
    </Dialog>
  );
}

/** Picks the bucket (reconnecting if needed), the destination prefix and evidence opt-in. `null` when cancelled. */
export function chooseS3ExportTarget(run: RunRecord): Promise<S3ExportChoice | null> {
  return mountDialog<S3ExportChoice | null>((close) => <ChooserBody run={run} close={close} />);
}
