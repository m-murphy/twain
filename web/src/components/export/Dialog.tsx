import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import "./exportDialog.css";

export interface DialogProps {
  title: string;
  /** Called on Escape, the close button and a backdrop click; omit to make the dialog undismissable (e.g. mid-upload). */
  onDismiss?: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
}

/** Modal frame: backdrop, titled panel, scrolling body, footer row. Used with `mountDialog`. */
export function Dialog({ title, onDismiss, children, footer, width = 620 }: DialogProps) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    panel.current?.focus();
  }, []);
  useEffect(() => {
    if (!onDismiss) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onDismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onDismiss]);

  return (
    <div className="xd-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onDismiss?.()}>
      <div
        ref={panel}
        className="xd-panel"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        style={{ width: `min(${width}px, calc(100vw - 32px))` }}
      >
        <div className="xd-head">
          <span className="xd-title">{title}</span>
          {onDismiss && (
            <button type="button" className="btn sm ghost" aria-label="Close" onClick={onDismiss}>
              <X size={14} />
            </button>
          )}
        </div>
        <div className="xd-body">{children}</div>
        {footer && <div className="xd-foot">{footer}</div>}
      </div>
    </div>
  );
}
