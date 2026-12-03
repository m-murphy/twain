import { Dialog } from "../../components/export/Dialog";
import { mountDialog } from "../../lib/cloud/mountDialog";
import type { S3ConnectionProfile } from "../../lib/s3/connectionProfiles";
import { S3ConnectCard } from "./S3ConnectCard";
import "./cloud.css";
import "./s3.css";

/**
 * The S3 credentials dialog for "Reconnect S3 & Resume": the Connect card pre-filled from the run's
 * saved connection profile, so only the keys need entering. Resolves with the connection ID the
 * user connected, or `null` when dismissed. Keys go straight into the credential session.
 */
export function openS3ReconnectDialog({ profile, notice }: { profile?: S3ConnectionProfile; notice: string }): Promise<string | null> {
  return mountDialog<string | null>((close) => (
    <Dialog title="Reconnect S3 to resume" onDismiss={() => close(null)} width={680}>
      <S3ConnectCard profile={profile} notice={notice} onCancel={() => close(null)} onConnected={(connectionId) => close(connectionId)} />
    </Dialog>
  ));
}
