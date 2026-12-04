/**
 * Small, React-free pieces of Pause and the "Leave site?" guard: the app shell installs the guard
 * only while a run executes in this tab (not once it is paused, finished or cancelled), and shows
 * the pausing copy while a soft stop waits for in-flight samples.
 */
import type { ActiveRunProgress } from "../types";

type UnloadTarget = Pick<EventTarget, "addEventListener" | "removeEventListener">;

/** Makes closing or reloading the tab show the browser's leave prompt. Returns the remover. */
export function installLeaveGuard(target: UnloadTarget): () => void {
  const onBeforeUnload = (ev: Event) => {
    ev.preventDefault();
    // Older browsers only prompt when `returnValue` is set to something non-empty.
    (ev as unknown as { returnValue: unknown }).returnValue = "A run is in progress.";
  };
  target.addEventListener("beforeunload", onBeforeUnload);
  return () => target.removeEventListener("beforeunload", onBeforeUnload);
}

/** Samples a soft stop still waits for: the ones downloading or demultiplexing right now. */
export function inFlightSamples(progress: ActiveRunProgress): number {
  const workers = progress.telemetry?.workers ?? [];
  return workers.filter((w) => w.phase === "demux" && w.sample !== null).length;
}

export function pausingMessage(inFlight: number): string {
  if (inFlight <= 0) return "Pausing…";
  return `Pausing… waiting for ${inFlight} in-flight ${inFlight === 1 ? "sample" : "samples"}`;
}
