"use client";

// Card #1032: a date entry with a visible calendar button. It keeps the browser's own <input type="date">, so typing a
// date, the locale's date order, mobile date wheels and validation stay exactly as they were; the button only opens the
// browser's picker. The value stays the controlled ISO yyyy-mm-dd the input reports: there is no second state.

import { useEffect, useRef, type InputHTMLAttributes } from "react";

/** The part of an input openPicker uses (an HTMLInputElement in the page; a stub in tests). */
export type PickerTarget = {
  disabled: boolean;
  readOnly: boolean;
  showPicker?: () => void;
  focus: () => void;
};

/**
 * Open the browser's date picker for `el`. showPicker throws without a user activation, on a disabled input and in a
 * cross-origin frame, and older browsers lack it: then focus the input, so the person can type or use the browser's own
 * key for the picker. Returns which path ran.
 */
export function openPicker(el: PickerTarget | null | undefined): "picker" | "focus" | "none" {
  if (!el || el.disabled || el.readOnly) return "none";
  if (typeof el.showPicker === "function") {
    try {
      el.showPicker();
      return "picker";
    } catch {
      // Fall through to focus.
    }
  }
  el.focus();
  return "focus";
}

/** The page attribute that brings the browser's own in-field icon back (globals.css): "off" = the picker fell back. */
export const PICKER_ATTR = "data-date-picker";

/** Whether this browser's inputs have showPicker (pass HTMLInputElement.prototype). */
export function canShowPicker(proto: unknown): boolean {
  return typeof (proto as { showPicker?: unknown } | null | undefined)?.showPicker === "function";
}

/**
 * Review #7480: where the button can only focus the input (no showPicker, or it threw: a cross-origin frame, a
 * browser policy), mark the page so globals.css shows the browser's own icon again. Once off, it stays off for the
 * page: the person keeps a calendar, at worst two icons.
 */
export function markPickerFallback(root: { setAttribute(name: string, value: string): void } | null | undefined): void {
  root?.setAttribute(PICKER_ATTR, "off");
}

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value"> & {
  value: string;
  /** Classes for the wrapper that holds the input and the button. The input keeps `className`. */
  wrapperClassName?: string;
  /** Names the calendar button ("Open calendar for <this>") where the input is named by a visible label, not
   *  aria-label; it leaves the input's own name alone. Defaults to aria-label. */
  calendarLabel?: string;
};

export function DateField({ wrapperClassName, calendarLabel, className, style, ...rest }: Props) {
  const ref = useRef<HTMLInputElement>(null);
  const label = calendarLabel ?? rest["aria-label"];
  const blocked = !!rest.disabled || !!rest.readOnly;
  useEffect(() => {
    if (!canShowPicker(HTMLInputElement.prototype)) markPickerFallback(document.documentElement);
  }, []);
  return (
    <span className={`inline-flex items-center gap-1${wrapperClassName ? ` ${wrapperClassName}` : ""}`}>
      {/* yd-date (globals.css) hides WebKit's own in-field icon while the button can open the picker. */}
      <input {...rest} ref={ref} type="date" className={className ? `yd-date ${className}` : "yd-date"} style={{ colorScheme: "dark", ...style }} />
      <button
        type="button"
        aria-label={label ? `Open calendar for ${label}` : "Open calendar"}
        title="Pick a date"
        disabled={blocked}
        // The click is the button's own: it must not reach a handler around the field (a dialog or the grid).
        onClick={(e) => {
          e.stopPropagation();
          if (openPicker(ref.current) === "focus") markPickerFallback(document.documentElement);
        }}
        className="shrink-0 rounded border border-slate-600 bg-slate-800 p-1 text-slate-200 hover:bg-slate-700 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-40 disabled:hover:bg-slate-800"
      >
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="4" width="18" height="18" rx="2" />
          <path d="M16 2v4M8 2v4M3 10h18" />
        </svg>
      </button>
    </span>
  );
}
