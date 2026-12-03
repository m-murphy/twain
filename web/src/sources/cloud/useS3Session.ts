import { useEffect, useState, useSyncExternalStore } from "react";
import { s3CredentialSession, type S3SessionStatus } from "../../lib/s3/credentialSession";

/** Re-renders on credential-session changes and once a minute (so expiry warnings advance). */
export function useS3SessionStatus(connectionId: string | undefined): S3SessionStatus {
  useSyncExternalStore(s3CredentialSession.subscribe, s3CredentialSession.version);
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 60_000);
    return () => clearInterval(id);
  }, []);
  return connectionId ? s3CredentialSession.status(connectionId) : { state: "disconnected" };
}
