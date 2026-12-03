import { useState, useSyncExternalStore } from "react";
import { RotateCw, Upload } from "lucide-react";
import type { ExportNotice, ExportTransferRequest } from "../../lib/cloud/exportTransfer";
import { mountDialog } from "../../lib/cloud/mountDialog";
import { summariseTransfers, type TransferSession } from "../../lib/cloud/transferSession";
import { Dialog } from "./Dialog";
import { FileSelectionList } from "./FileSelectionList";
import { TransferProgressList } from "./TransferProgressList";

const MAX_NOTICE_ITEMS = 12;

export function ExportNotices({ notices }: { notices: readonly ExportNotice[] }) {
  return (
    <>
      {notices.map((n) => (
        <div key={n.id} className={`alert-banner ${n.tone === "warn" ? "warn" : ""} xd-notice`}>
          <div style={{ minWidth: 0 }}>
            <div>{n.title}</div>
            {n.items.length > 0 && (
              <ul>
                {n.items.slice(0, MAX_NOTICE_ITEMS).map((item) => (
                  <li key={item}>{item}</li>
                ))}
                {n.items.length > MAX_NOTICE_ITEMS && <li>and {n.items.length - MAX_NOTICE_ITEMS} more</li>}
              </ul>
            )}
          </div>
        </div>
      ))}
    </>
  );
}

const noopSubscribe = () => () => {};
const NO_ITEMS: never[] = [];

function TransferDialogBody({ request, close }: { request: ExportTransferRequest; close(session: TransferSession | null): void }) {
  const [selected, setSelected] = useState(
    () => new Set(request.files.filter((f) => f.selected && !f.disabledReason).map((f) => f.path))
  );
  const [session, setSession] = useState<TransferSession | null>(null);
  const items = useSyncExternalStore(session?.subscribe ?? noopSubscribe, () => session?.items() ?? NO_ITEMS);
  // `running` changes with item states, so reading it on each render is current.
  const running = session?.running() ?? false;
  const sum = summariseTransfers(items);

  const start = () => {
    const s = request.createSession(request.files.filter((f) => selected.has(f.path)).map((f) => f.path));
    setSession(s);
    void s.start();
  };

  const footer = !session ? (
    <>
      <span className="xd-foot-note">To {request.destinationLabel}</span>
      <button type="button" className="btn" onClick={() => close(null)}>
        Cancel
      </button>
      <button type="button" className="btn primary" disabled={selected.size === 0} onClick={start}>
        <Upload size={13} /> {request.actionLabel}
      </button>
    </>
  ) : running ? (
    <>
      <span className="xd-foot-note">Keep this tab open until the upload finishes.</span>
      <button type="button" className="btn danger" onClick={() => session.cancel()}>
        Stop
      </button>
    </>
  ) : (
    <>
      <span className="xd-foot-note">
        {sum.failed === 0 ? `All ${sum.done} uploaded to ${request.destinationLabel}.` : `${sum.failed} failed. Already uploaded files won't be sent again.`}
      </span>
      {sum.failed > 0 && (
        <button type="button" className="btn" onClick={() => void session.retryFailed()}>
          <RotateCw size={13} /> Retry failed ({sum.failed})
        </button>
      )}
      <button type="button" className="btn primary" onClick={() => close(session)}>
        Done
      </button>
    </>
  );

  return (
    <Dialog title={request.title} onDismiss={running ? undefined : () => close(session)} footer={footer}>
      <ExportNotices notices={request.notices} />
      {session ? (
        <TransferProgressList items={items} corsAccess={request.corsAccess} />
      ) : (
        <FileSelectionList files={request.files} selected={selected} onChange={setSelected} />
      )}
    </Dialog>
  );
}

/** The shared export dialog: pick files, upload with per-file progress, retry failures. */
export function showExportTransferDialog(request: ExportTransferRequest): Promise<TransferSession | null> {
  return mountDialog<TransferSession | null>((close) => <TransferDialogBody request={request} close={close} />);
}
