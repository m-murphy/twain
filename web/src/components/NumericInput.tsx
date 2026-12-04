import { useEffect, useRef, useState, type InputHTMLAttributes } from "react";

export interface NumericInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "defaultValue" | "onChange"> {
  value: number;
  /** Value used when the field is left empty or non-finite on blur. Defaults to the last valid `value`. */
  emptyFallback?: number;
  min?: number;
  max?: number;
  integer?: boolean;
  /**
   * - `"change"` (default): commits valid non-empty finite numbers as the user types while keeping
   *   the raw string draft intact during editing so clearing/typing decimals or `0` never snaps back.
   * - `"blur"`: only commits on blur, Enter, or unmount (use when sibling fields have coupled
   *   normalization constraints so intermediate keystrokes like `"7"` on the way to `"70"` never
   *   clamp another field).
   */
  commitOn?: "change" | "blur";
  onChange: (value: number) => void;
}

export function clampNumericValue(raw: number, min?: number, max?: number, integer?: boolean): number {
  let v = integer ? Math.round(raw) : raw;
  if (min !== undefined && v < min) v = min;
  if (max !== undefined && v > max) v = max;
  return Object.is(v, -0) ? 0 : v;
}

/** Parses an in-progress text draft for live `onChange` updates; returns `null` for empty/partial input. */
export function parseLiveNumericDraft(
  raw: string,
  opts: { min?: number; max?: number; integer?: boolean } = {}
): number | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "-" || trimmed === "." || trimmed === "-.") return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return clampNumericValue(parsed, opts.min, opts.max, opts.integer);
}

/** Commits a draft string on blur/Enter, falling back cleanly when empty or non-finite. */
export function commitNumericDraft(
  raw: string,
  fallbackValue: number,
  opts: { min?: number; max?: number; integer?: boolean } = {}
): number {
  const trimmed = raw.trim();
  const fallback = clampNumericValue(fallbackValue, opts.min, opts.max, opts.integer);
  if (trimmed === "") return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return clampNumericValue(parsed, opts.min, opts.max, opts.integer);
}

export function NumericInput({
  value,
  emptyFallback,
  min,
  max,
  integer = false,
  commitOn = "change",
  onChange,
  onFocus,
  onBlur,
  onKeyDown,
  ...rest
}: NumericInputProps) {
  const [draft, setDraft] = useState<string>(() => String(value));
  const [commitSeq, setCommitSeq] = useState(0);
  const focusedRef = useRef(false);
  const skipBlurCommitRef = useRef(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const latestRef = useRef({ value, emptyFallback, min, max, integer, onChange });
  latestRef.current = { value, emptyFallback, min, max, integer, onChange };

  // Sync draft when the external value changes (profile switch / reset) or after a commit
  // where the parent clamped the submitted value back to the same number.
  useEffect(() => {
    if (!focusedRef.current) {
      setDraft(String(value));
    }
  }, [value, commitSeq]);

  // If the popover/parent unmounts while the input still holds focus (React fires no blur on
  // unmount), commit any pending draft unless Escape explicitly cancelled it.
  useEffect(() => {
    return () => {
      if (!focusedRef.current || skipBlurCommitRef.current) return;
      const cur = latestRef.current;
      const next = commitNumericDraft(draftRef.current, cur.emptyFallback ?? cur.value, {
        min: cur.min,
        max: cur.max,
        integer: cur.integer,
      });
      if (next !== cur.value) cur.onChange(next);
    };
  }, []);

  const commitDraft = (raw: string) => {
    const next = commitNumericDraft(raw, emptyFallback ?? value, { min, max, integer });
    draftRef.current = String(next);
    setDraft(String(next));
    if (next !== value) onChange(next);
    setCommitSeq((s) => s + 1);
  };

  return (
    <input
      {...rest}
      type="number"
      min={min}
      max={max}
      value={draft}
      onFocus={(e) => {
        focusedRef.current = true;
        skipBlurCommitRef.current = false;
        onFocus?.(e);
      }}
      onChange={(e) => {
        const raw = e.target.value;
        draftRef.current = raw;
        setDraft(raw);
        if (commitOn !== "change") return;
        const next = parseLiveNumericDraft(raw, { min, max, integer });
        if (next !== null && next !== value) onChange(next);
      }}
      onBlur={(e) => {
        focusedRef.current = false;
        if (skipBlurCommitRef.current) {
          skipBlurCommitRef.current = false;
          onBlur?.(e);
          return;
        }
        commitDraft(e.target.value);
        onBlur?.(e);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          skipBlurCommitRef.current = true;
          focusedRef.current = false;
          commitDraft(e.currentTarget.value);
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          if (draft !== String(value)) e.preventDefault();
          skipBlurCommitRef.current = true;
          focusedRef.current = false;
          draftRef.current = String(value);
          setDraft(String(value));
          e.currentTarget.blur();
        }
        onKeyDown?.(e);
      }}
    />
  );
}

export interface NullableNumericInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "defaultValue" | "onChange"> {
  value: number | null;
  min?: number;
  max?: number;
  integer?: boolean;
  onChange: (value: number | null) => void;
}

/** Variant of `NumericInput` where clearing the field commits `null` (disabled/unset). */
export function NullableNumericInput({
  value,
  min,
  max,
  integer = false,
  onChange,
  onFocus,
  onBlur,
  onKeyDown,
  ...rest
}: NullableNumericInputProps) {
  const format = (v: number | null) => (v === null ? "" : String(v));
  const [draft, setDraft] = useState<string>(() => format(value));
  const [commitSeq, setCommitSeq] = useState(0);
  const focusedRef = useRef(false);
  const skipBlurCommitRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current) {
      setDraft(format(value));
    }
  }, [value, commitSeq]);

  const commitDraft = (raw: string, badInput = false) => {
    const trimmed = raw.trim();
    if (badInput) {
      setDraft(format(value));
      setCommitSeq((s) => s + 1);
      return;
    }
    if (trimmed === "") {
      setDraft("");
      if (value !== null) onChange(null);
      setCommitSeq((s) => s + 1);
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      setDraft(format(value));
      setCommitSeq((s) => s + 1);
      return;
    }
    const next = clampNumericValue(parsed, min, max, integer);
    setDraft(String(next));
    if (next !== value) onChange(next);
    setCommitSeq((s) => s + 1);
  };

  return (
    <input
      {...rest}
      type="number"
      min={min}
      max={max}
      value={draft}
      onFocus={(e) => {
        focusedRef.current = true;
        skipBlurCommitRef.current = false;
        onFocus?.(e);
      }}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        if (raw.trim() === "") {
          // Browsers report `""` with `validity.badInput === true` for partial inputs like `"-"` or
          // `"1e"`; wait for blur/completion instead of disabling the setting mid-edit.
          if (!e.target.validity?.badInput && value !== null) onChange(null);
          return;
        }
        const next = parseLiveNumericDraft(raw, { min, max, integer });
        if (next !== null && next !== value) onChange(next);
      }}
      onBlur={(e) => {
        focusedRef.current = false;
        if (skipBlurCommitRef.current) {
          skipBlurCommitRef.current = false;
          onBlur?.(e);
          return;
        }
        commitDraft(e.target.value, Boolean(e.target.validity?.badInput));
        onBlur?.(e);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          skipBlurCommitRef.current = true;
          focusedRef.current = false;
          commitDraft(e.currentTarget.value, Boolean(e.currentTarget.validity?.badInput));
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          if (draft !== format(value)) e.preventDefault();
          skipBlurCommitRef.current = true;
          focusedRef.current = false;
          setDraft(format(value));
          e.currentTarget.blur();
        }
        onKeyDown?.(e);
      }}
    />
  );
}
