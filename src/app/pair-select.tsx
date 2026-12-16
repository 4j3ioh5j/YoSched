"use client";

import { pairSelectText } from "@/lib/merge-dialog-look";

/** Card #1018 L2: a pairing menu drawn as the mockup's .sel ("CALL ▾"); the real select lies over it,
 *  unseen, so the keyboard, screen readers and the browser's own list stay native. The drawn text is
 *  aria-hidden: the select itself is what is read out. Card #1018 L3a: shared with the Pairings list
 *  (mockup M1c, 120px wide there); `disabled` reaches the native select and dims the box; `none` is the
 *  value that shows "Choose" (null: no such value, every value shows its option's label). */
export function PairSelect({ value, none, options, onChange, minWidth = 150, disabled = false, "aria-label": ariaLabel }: {
  value: string;
  none: string | null;
  options: readonly { value: string; label: string }[];
  onChange: (v: string) => void;
  minWidth?: number;
  disabled?: boolean;
  "aria-label"?: string;
}) {
  const text = pairSelectText(options, value, none);
  return (
    <span style={{ minWidth }} className={`relative ml-auto inline-flex items-center rounded-md border border-[#475569] bg-[#1e293b] px-2 py-1 text-[#e2e8f0] focus-within:ring-2 focus-within:ring-blue-500 ${disabled ? "cursor-not-allowed opacity-50" : ""}`}>
      <span aria-hidden="true" className={text === null ? "text-[#94a3b8]" : undefined}>{text ?? "Choose"} ▾</span>
      <select data-pair-select aria-label={ariaLabel} disabled={disabled} className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed" value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </span>
  );
}
