/**
 * Cancel's choice for a run with finished samples, and the notices that report it. "Call completed
 * samples now" runs Pass 2 over the finished subset and saves a normal record; "Discard" frees the
 * run's storage. A cancel with nothing finished discards without asking.
 */
import type { RunRecord } from "../types";

export type CancelChoice = "call-completed" | "discard";

/** The `failedSamples` error for samples a Call completed samples now run never processed. */
export const NOT_PROCESSED_MESSAGE = "Not processed (run cancelled before this sample finished)";

const samples = (n: number) => `${n} finished ${n === 1 ? "sample" : "samples"}`;

/**
 * The notice right after a cancel. `waitingFor` names the provider a re-authorisation pause was
 * waiting on, when there was one.
 */
export function cancelledMessage({
  runName,
  choice,
  completed,
  waitingFor,
}: {
  runName: string;
  choice: CancelChoice;
  completed: number;
  waitingFor?: string;
}): string {
  const head = `Cancelled ${runName}${waitingFor ? ` while it was waiting for you to reconnect ${waitingFor}` : ""}.`;
  if (completed > 0 && choice === "call-completed") return `${head} Calling its ${samples(completed)} now.`;
  if (completed > 0) {
    const verb = completed === 1 ? "was" : "were";
    return `${head} Its ${samples(completed)} ${verb} discarded, and its temporary downloads were removed.`;
  }
  return waitingFor ? `${head} The run wasn't saved, and its temporary downloads were removed.` : head;
}

/** The notice once Call completed samples now has saved the run's record. */
export function calledCompletedMessage(record: Pick<RunRecord, "name" | "sampleNames" | "failedSamples">): string {
  const called = record.sampleNames.length;
  const failed = record.failedSamples ?? [];
  const notProcessed = failed.filter((f) => f.error === NOT_PROCESSED_MESSAGE).length;
  const otherFailed = failed.length - notProcessed;
  let msg = `Saved ${record.name} with ${called} called ${called === 1 ? "sample" : "samples"}.`;
  if (notProcessed > 0) {
    msg += ` ${notProcessed} ${notProcessed === 1 ? "wasn't" : "weren't"} processed because the run was cancelled`;
    msg += otherFailed > 0 ? `; ${otherFailed} failed to download.` : ".";
  } else if (otherFailed > 0) {
    msg += ` ${otherFailed} failed to download.`;
  }
  return msg;
}

/**
 * What Cancel does for the job executing here: ask (Call completed samples now or Discard) when a new
 * run or resume has finished samples; otherwise stop at once. Cancelling Call completed samples now
 * itself never asks again (that would restart it): it just stops, and the run stays paused.
 */
export function cancelAction(kind: "new-run" | "resume" | "call-completed" | "recall", completed: number): "ask" | "stop" {
  if (kind === "call-completed" || kind === "recall") return "stop";
  return completed > 0 ? "ask" : "stop";
}

/** The notice when Call completed samples now was cancelled: the run keeps its finished samples. */
export function callCompletedStoppedMessage(runName: string): string {
  return `Stopped calling ${runName}'s completed samples. Its finished samples are kept; open it from the sidebar.`;
}

/**
 * The Running view when this tab runs nothing: queued runs held by a Pause here, waiting for the
 * tab that owns the queue, or none.
 */
export function idleRunningMessage({ held, heldCount, startable }: { held: boolean; heldCount: number; startable: number }): string {
  if (held && heldCount > 0) {
    return `The queue is paused here (${heldCount} waiting). Resume a run or start the queue to continue.`;
  }
  if (startable > 0) {
    const runs = startable === 1 ? "run is" : "runs are";
    return `${startable} queued ${runs} waiting. Another twain tab is running the queue; they start here if that tab closes.`;
  }
  return "No runs are queued.";
}
