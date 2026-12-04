/** Lazy third-party script loading for GIS and Google Picker (`gapi`). */

export const GIS_SCRIPT_URL = "https://accounts.google.com/gsi/client";
export const GAPI_SCRIPT_URL = "https://apis.google.com/js/api.js";

export interface ScriptHost {
  createElement(tag: "script"): HTMLScriptElement;
  head: { appendChild(node: HTMLScriptElement): unknown };
}

const loads = new Map<string, Promise<void>>();

/** Injects `<script src>` once per URL; failed loads are forgotten so a later call retries. */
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
