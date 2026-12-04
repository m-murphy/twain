import { useSyncExternalStore } from "react";
import { googleSession, type GoogleProfile } from "../../lib/google/session";

/** The connected Google account (or null), re-rendering on connect and disconnect. */
export function useGoogleProfile(): GoogleProfile | null {
  return useSyncExternalStore(googleSession.subscribe, googleSession.profile, () => null);
}

function subscribeOnline(listener: () => void): () => void {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}

/** `navigator.onLine`, live. Source tabs don't receive App's online state, so they read it here. */
export function useOnline(): boolean {
  return useSyncExternalStore(subscribeOnline, () => navigator.onLine, () => true);
}
