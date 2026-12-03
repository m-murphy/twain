/**
 * Provider-keyed reconnect actions for a paused run. When the runner pauses on a
 * `needs-user-gesture` credential error, the pause banner looks up the paused provider here. If it
 * finds one, the button re-authorises inside the click (the user gesture) and then resumes.
 * Providers register themselves from their resolver module. Nothing here touches `window`.
 */
import type { PausedState } from "../../engine/remoteDispatch";
import type { RemoteFastqKind } from "../../types";

export interface ReconnectProvider {
  /** Shown as "Reconnect <label> to continue". */
  label: string;
  /** Re-authorises interactively. Call only from a click handler. Rejects when the user doesn't finish. */
  reconnect(): Promise<void>;
  /** Optional warm-up (for example loading a script) so `reconnect()` can open its popup inside the click. */
  prepare?(): Promise<void>;
}

export type ReconnectLookup = (kind: RemoteFastqKind) => ReconnectProvider | undefined;

const providers = new Map<RemoteFastqKind, ReconnectProvider>();

export function registerReconnect(kind: RemoteFastqKind, provider: ReconnectProvider): void {
  providers.set(kind, provider);
}

export const getReconnect: ReconnectLookup = (kind) => providers.get(kind);

export interface PauseBannerCopy {
  title: string;
  action: string;
}

export function pauseBanner(paused: Pick<PausedState, "providerKind">, lookup: ReconnectLookup = getReconnect): PauseBannerCopy {
  const provider = lookup(paused.providerKind);
  if (!provider) return { title: `Paused — ${paused.providerKind} needs you to re-authorise.`, action: "Resume" };
  return { title: `Reconnect ${provider.label} to continue`, action: `Reconnect ${provider.label}` };
}

/** Re-authorises the paused provider (when it can) and then resumes. On failure the run stays paused. */
export async function reconnectAndResume(
  paused: Pick<PausedState, "providerKind" | "resume">,
  lookup: ReconnectLookup = getReconnect
): Promise<void> {
  await lookup(paused.providerKind)?.reconnect();
  paused.resume();
}

/** The notice after the user cancels a run that was paused for re-authorisation. */
export function cancelledWhilePausedMessage({
  runName,
  paused,
  lookup = getReconnect,
}: {
  runName: string;
  paused: Pick<PausedState, "providerKind">;
  lookup?: ReconnectLookup;
}): string {
  const label = lookup(paused.providerKind)?.label ?? paused.providerKind;
  return `Cancelled ${runName} while it was waiting for you to reconnect ${label}. The run wasn't saved, and its temporary downloads were removed.`;
}
