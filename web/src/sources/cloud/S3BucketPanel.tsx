import { useState } from "react";
import { Database, LogOut, Repeat } from "lucide-react";
import { describeConnection, s3ConnectionProfiles, type S3ConnectionProfile } from "../../lib/s3/connectionProfiles";
import { s3CredentialSession, type S3SessionStatus } from "../../lib/s3/credentialSession";
import type { FastqSourceTabProps } from "../sourceTab";
import { S3ConnectCard } from "./S3ConnectCard";
import { S3SelectableBrowser } from "./S3SelectableBrowser";
import { useS3SessionStatus } from "./useS3Session";
import "./s3.css";

function formatExpiry(expiresAt: number, now = Date.now()): string {
  const mins = Math.round((expiresAt - now) / 60_000);
  const at = new Date(expiresAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  if (mins <= 0) return `expired ${at}`;
  return mins < 120 ? `expire in ${mins} min (${at})` : `expire ${at}`;
}

function reconnectNotice(status: S3SessionStatus): string | undefined {
  if (status.state === "expired") return "These credentials have expired. Enter fresh keys to keep browsing.";
  if (status.state === "needs-reconnect") {
    return status.reason === "expired"
      ? "The storage provider says these credentials have expired. Enter fresh keys to keep browsing."
      : "The storage provider rejected these keys. Check them and reconnect.";
  }
  return undefined;
}

/**
 * "S3-compatible bucket" cloud storage mode: the Connect card until a connection is live, then the
 * prefix browser with FASTQ selection and staging. Which connection is shown comes from the most recently used profile, and the
 * keys from the credential session, so both survive switching tabs.
 */
export function S3BucketPanel({ onStage, onError }: FastqSourceTabProps) {
  const [profile, setProfile] = useState<S3ConnectionProfile | undefined>(() => s3ConnectionProfiles.lastUsed());
  const [prefix, setPrefix] = useState(profile?.lastPrefix ?? "");
  const [changing, setChanging] = useState(false);
  const status = useS3SessionStatus(profile?.id);

  const live = status.state === "connected" || status.state === "expiring-soon";
  if (!profile || !live || changing) {
    return (
      <S3ConnectCard
        key={profile?.id ?? "new"}
        profile={profile}
        notice={changing ? undefined : reconnectNotice(status)}
        onCancel={changing && live ? () => setChanging(false) : undefined}
        onConnected={(connectionId, startPrefix) => {
          setProfile(s3ConnectionProfiles.get(connectionId));
          setPrefix(startPrefix);
          setChanging(false);
        }}
      />
    );
  }

  const { connection } = profile;
  let endpointHost = "";
  try {
    endpointHost = describeConnection(connection).endpointHost;
  } catch {
    // A stored profile that no longer validates still shows its bucket.
  }

  return (
    <div className="bs-panel">
      <div className="bs-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <Database size={15} style={{ color: "var(--brand)", flexShrink: 0 }} />
          <span className="s3-title">{connection.bucket}</span>
          <span className="cloud-hint s3-host">{endpointHost}</span>
          {status.state === "expiring-soon" && <span className="pill warn">Expires soon</span>}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <button type="button" className="btn sm ghost" onClick={() => setChanging(true)} title="Connect to another bucket">
            <Repeat size={13} /> Change
          </button>
          <button
            type="button"
            className="btn sm ghost"
            onClick={() => s3CredentialSession.disconnectAll()}
            title="Forget all S3 keys in this tab (memory and session storage)"
          >
            <LogOut size={13} /> Disconnect
          </button>
        </div>
      </div>

      {status.state === "expiring-soon" && (
        <div className="alert-banner warn">
          <div>
            <b>Your credentials {formatExpiry(status.expiresAt)}.</b> A long run may fail partway once they expire. Reconnect with
            fresh keys before starting a large run.
          </div>
        </div>
      )}

      <S3SelectableBrowser
        key={profile.id}
        connectionId={profile.id}
        connection={connection}
        prefix={prefix}
        onStage={onStage}
        onError={onError}
        onNavigate={(next) => {
          setPrefix(next);
          s3ConnectionProfiles.setLastPrefix(profile.id, next);
        }}
      />
    </div>
  );
}
