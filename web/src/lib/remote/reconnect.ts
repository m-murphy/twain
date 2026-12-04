/**
 * Provider-keyed reconnect actions for a paused run. When the runner pauses on a
 * `needs-user-gesture` credential error, the pause banner looks up the paused provider here. If it
 * finds one, the button re-authorises inside the click (the user gesture) and then resumes.
 * Providers register themselves from their resolver module. Nothing here touches `window`.
 */
import type { PausedState } from "../../engine/remoteDispatch";
import type { RemoteFastqFile, RemoteFastqKind } from "../../types";
import { cancelledMessage, type CancelChoice } from "../runCancel";

/** What a reconnect is for: the descriptors that must be readable afterwards (for example the BaseSpace projects or S3 connections they name). */
export interface ReconnectTarget {
  descriptors: readonly RemoteFastqFile[];
}

export interface ReconnectProvider {
  /** Shown as "Reconnect <label> to continue". */
  label: string;
  /**
   * Re-authorises interactively. Call only from a click handler. Rejects when the user doesn't
   * finish. With a target, it re-authorises what those descriptors need (and resolves without
   * asking when the tab already holds it); without one, it does the provider's general sign-in.
   */
  reconnect(target?: ReconnectTarget): Promise<void>;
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
  // Expired presigned links can't be renewed here: the user pauses and pastes fresh ones on the card.
  if (paused.providerKind === "presigned") return { title: "Presigned links expired.", action: "Try again" };
  const provider = lookup(paused.providerKind);
  if (!provider) return { title: `Paused — ${paused.providerKind} needs you to re-authorise.`, action: "Resume" };
  return { title: `Reconnect ${provider.label} to continue`, action: `Reconnect ${provider.label}` };
}

/** Re-authorises the paused provider (when it can) and then resumes. On failure the run stays paused. */
export async function reconnectAndResume(
  paused: Pick<PausedState, "providerKind" | "resume" | "descriptors">,
  lookup: ReconnectLookup = getReconnect
): Promise<void> {
  await lookup(paused.providerKind)?.reconnect(paused.descriptors ? { descriptors: paused.descriptors } : undefined);
  paused.resume();
}

/** One "Reconnect <Provider> & Resume" click on a checkpoint's resume card. */
export interface ReconnectForResume<P extends RemoteFastqKind> {
  provider: P;
  /** The remaining samples' descriptors for this provider. */
  descriptors: readonly RemoteFastqFile[];
  /** Providers already reconnected for this checkpoint (earlier clicks). */
  reconnected: readonly P[];
  /** Every provider the checkpoint needs reconnected before it can resume. */
  required: readonly P[];
  /** Continues the run; called once every required provider is reconnected. */
  resume(reconnected: P[]): Promise<void> | void;
}

/**
 * Reconnects one provider inside the click, then resumes once every required provider is
 * reconnected. Returns the providers reconnected so far. When reconnecting fails (or the provider
 * has no reconnect), it rejects without resuming, so the checkpoint stays where it was.
 */
export async function reconnectForResume<P extends RemoteFastqKind>(
  req: ReconnectForResume<P>,
  lookup: ReconnectLookup = getReconnect
): Promise<P[]> {
  const provider = lookup(req.provider);
  if (!provider) throw new Error(`Reconnecting ${req.provider} isn't available in this version of twain.`);
  await provider.reconnect({ descriptors: req.descriptors });
  const reconnected = req.reconnected.includes(req.provider) ? [...req.reconnected] : [...req.reconnected, req.provider];
  if (req.required.every((p) => reconnected.includes(p))) await req.resume(reconnected);
  return reconnected;
}

/**
 * The notice after the user cancels a run that was paused for re-authorisation: what happened to
 * its `completed` finished samples (`choice`).
 */
export function cancelledWhilePausedMessage({
  runName,
  paused,
  choice,
  completed,
  lookup = getReconnect,
}: {
  runName: string;
  paused: Pick<PausedState, "providerKind">;
  choice: CancelChoice;
  completed: number;
  lookup?: ReconnectLookup;
}): string {
  const label = lookup(paused.providerKind)?.label ?? paused.providerKind;
  return cancelledMessage({ runName, choice, completed, waitingFor: label });
}
