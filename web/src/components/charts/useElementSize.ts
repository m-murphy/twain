import { useEffect, useRef, useState, type RefObject } from "react";

export interface ElementSize {
  width: number;
  height: number;
}

/**
 * Tracks an element's live CSS pixel box via `ResizeObserver` so SVG charts render
 * 1:1 in CSS pixels with crisp typography and exact pointer coordinate mapping.
 */
export function useElementSize<T extends HTMLElement = HTMLDivElement>(
  fallbackWidth = 600,
  fallbackHeight = 300
): { ref: RefObject<T | null>; width: number; height: number } {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState<ElementSize>({
    width: fallbackWidth,
    height: fallbackHeight,
  });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const update = () => {
      const rect = el.getBoundingClientRect();
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      if (w > 0 || h > 0) {
        setSize((prev) =>
          prev.width === (w || prev.width) && prev.height === (h || prev.height)
            ? prev
            : { width: w || prev.width, height: h || prev.height }
        );
      }
    };

    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (!box) return;
      const w = Math.round(box.width);
      const h = Math.round(box.height);
      setSize((prev) =>
        prev.width === (w || prev.width) && prev.height === (h || prev.height)
          ? prev
          : { width: w || prev.width, height: h || prev.height }
      );
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return { ref, width: size.width, height: size.height };
}
