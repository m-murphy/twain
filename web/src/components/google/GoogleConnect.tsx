/**
 * Google account state shared by every Google feature: offline notice, "Connect Google",
 * popup-blocked / cancelled messages, and the connected account chip with Disconnect. Children
 * render only while connected and online.
 */
import { useEffect, useState, type ReactNode } from "react";
import { HardDrive, Loader2, LogOut, WifiOff } from "lucide-react";
import { describeGoogleError } from "../../lib/google/errors";
import { googleSession, type GoogleProfile } from "../../lib/google/session";
import { useGoogleProfile, useOnline } from "./useGoogleSession";

export interface GoogleConnectProps {
  /** Header text while disconnected, e.g. "Connect Google Drive". */
  title: string;
  /** What connecting unlocks, shown while disconnected. */
  description: ReactNode;
  children?: (profile: GoogleProfile) => ReactNode;
}

export function GoogleConnect({ title, description, children }: GoogleConnectProps) {
  const profile = useGoogleProfile();
  const online = useOnline();
  const [busy, setBusy] = useState<"connect" | "disconnect" | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The user opened a Google feature: load Identity Services now so the popup opens inside the click.
  useEffect(() => {
    if (online) void googleSession.prepare();
  }, [online]);

  if (!online) {
    return (
      <div className="bs-panel">
        <div className="bs-empty">
          <WifiOff size={15} /> Google is offline — unavailable. Local files still work.
        </div>
      </div>
    );
  }

  const handleConnect = async () => {
    setBusy("connect");
    setError(null);
    try {
      await googleSession.connect();
    } catch (err) {
      setError(describeGoogleError(err));
    } finally {
      setBusy(null);
    }
  };

  const handleDisconnect = async () => {
    setBusy("disconnect");
    setError(null);
    try {
      await googleSession.disconnect();
    } finally {
      setBusy(null);
    }
  };

  if (!profile) {
    return (
      <div className="bs-panel">
        <div className="bs-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <HardDrive size={16} style={{ color: "var(--brand)" }} />
            <span style={{ fontWeight: 600, fontSize: 13.5 }}>{title}</span>
          </div>
          <span className="pill brand">Picked files only</span>
        </div>
        <div style={{ fontSize: 12.5, color: "var(--fg-2)", lineHeight: 1.5 }}>{description}</div>
        <div className="bs-connect-row">
          <button
            type="button"
            className="btn primary"
            onClick={() => void handleConnect()}
            disabled={busy !== null}
            style={{ whiteSpace: "nowrap" }}
          >
            {busy === "connect" ? <Loader2 size={14} className="spin" /> : <HardDrive size={14} />}
            {busy === "connect" ? "Waiting for Google…" : "Connect Google"}
          </button>
        </div>
        {error && <div className="alert-banner err" style={{ marginTop: 4 }}>{error}</div>}
      </div>
    );
  }

  return (
    <div className="bs-panel">
      <div className="bs-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <span
            aria-hidden
            style={{
              width: 22,
              height: 22,
              borderRadius: "50%",
              background: "var(--brand)",
              color: "#fff",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 11.5,
              fontWeight: 600,
              flexShrink: 0,
            }}
          >
            {(profile.name || profile.email).charAt(0).toUpperCase()}
          </span>
          <span style={{ fontWeight: 600, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {profile.name}
          </span>
          <span style={{ fontSize: 11.5, color: "var(--fg-2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {profile.email}
          </span>
        </div>
        <button
          type="button"
          className="btn sm ghost"
          onClick={() => void handleDisconnect()}
          disabled={busy !== null}
          title="Revoke twain's Google access and sign out"
        >
          {busy === "disconnect" ? <Loader2 size={12} className="spin" /> : <LogOut size={12} />} Disconnect
        </button>
      </div>
      {error && <div className="alert-banner err" style={{ marginTop: 4 }}>{error}</div>}
      {children?.(profile)}
    </div>
  );
}
