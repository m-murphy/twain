/**
 * Lazy third-party script loading for Google Identity Services and the Picker (`gapi`). Nothing is
 * injected at import time; a script loads only when a Google feature first needs it.
 */

export const GIS_SCRIPT_URL = "https://accounts.google.com/gsi/client";
export const GAPI_SCRIPT_URL = "https://apis.google.com/js/api.js";

/** The slice of `Document` the loader needs; tests pass a fake. */
export interface ScriptHost {
  createElement(tag: "script"): HTMLScriptElement;
  head: { appendChild(node: HTMLScriptElement): unknown };
}

const loads = new Map<string, Promise<void>>();

/**
 * Injects `<script src>` once per URL and resolves when it loads. A failed load is forgotten, so
 * a later call (for example after coming back online) retries.
 */
export function loadScriptOnce(src: string, host: ScriptHost = document): Promise<void> {
  const existing = loads.get(src);
  if (existing) return existing;
  const loading = new Promise<void>((resolve, reject) => {
    const script = host.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      loads.delete(src);
      script.remove();
      reject(new Error(`Couldn't load ${src}`));
    };
    host.head.appendChild(script);
  });
  loads.set(src, loading);
  return loading;
}
