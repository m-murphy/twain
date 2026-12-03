/**
 * Mounts a modal in its own React root and resolves with whatever the content passes to `close`.
 * Export destinations only get `choose()`/`export()` from Run Detail, with no UI hook, so they
 * open their dialogs through this. The root is unmounted and removed on close.
 */
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";

export function mountDialog<R>(render: (close: (result: R) => void) => ReactNode): Promise<R> {
  return new Promise<R>((resolve) => {
    const host = document.createElement("div");
    host.className = "xd-host";
    document.body.appendChild(host);
    const root = createRoot(host);
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    let closed = false;
    const close = (result: R) => {
      if (closed) return;
      closed = true;
      // Unmount after the current event finishes so React isn't torn down mid-handler.
      queueMicrotask(() => {
        root.unmount();
        host.remove();
        previousFocus?.focus();
      });
      resolve(result);
    };
    root.render(render(close));
  });
}
