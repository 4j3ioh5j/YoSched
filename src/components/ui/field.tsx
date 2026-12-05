"use client";

import { useState, type ReactNode } from "react";
import { buttonClass } from "./button";

// Card #719: a label above every field (never only a placeholder that disappears), an optional
// one-line hint under it, and a file chooser that is a real button with a box for the file's name.

export const inputClass = "block w-full rounded-md border border-slate-500 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-600 focus:border-sky-400 focus:outline-none";

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-sm font-semibold text-slate-300">{label}</span>
      {children}
      {hint && <span className="mt-1.5 block text-xs text-slate-500">{hint}</span>}
    </label>
  );
}

export function CheckField({ name, children }: { name: string; children: ReactNode }) {
  return (
    <label className="flex items-start gap-2.5 text-sm text-slate-300">
      <input name={name} type="checkbox" value="true" className="mt-0.5 h-4 w-4" />
      <span>{children}</span>
    </label>
  );
}

/** A file chooser: the browser's own input stays (its name= goes into the form's FormData) but is
 *  hidden from sight; it sits inside a label that looks like a button, so a click or the keyboard
 *  opens it. The box beside it shows the chosen file's name. */
export function FileField({ label, name, accept, required, onChange, chooseText = "Choose file…" }:
  { label: string; name: string; accept?: string; required?: boolean; onChange?: () => void; chooseText?: string }) {
  const [chosen, setChosen] = useState<string | null>(null);
  return (
    <div className="block">
      <span className="mb-1.5 block text-sm font-semibold text-slate-300">{label}</span>
      <span className="flex items-center gap-2.5">
        <label className={`${buttonClass("secondary")} cursor-pointer focus-within:ring-2 focus-within:ring-sky-400`}>
          {chooseText}
          <input name={name} type="file" accept={accept} required={required} aria-label={label} className="sr-only"
            onChange={(e) => { setChosen(e.currentTarget.files?.[0]?.name ?? null); onChange?.(); }} />
        </label>
        <span className={`min-w-0 flex-1 truncate rounded-md border border-dashed border-slate-600 px-3 py-2 text-sm ${chosen ? "text-slate-200" : "italic text-slate-500"}`} title={chosen ?? undefined}>
          {chosen ?? "No file chosen"}
        </span>
      </span>
    </div>
  );
}

/** One action's form, in its own box with a title; Cancel closes it. */
export function ActionPanel({ title, tone = "normal", children, ...data }: { title: string; tone?: "normal" | "danger"; children: ReactNode } & Record<`data-${string}`, string>) {
  return (
    <div {...data} className={`mt-4 rounded-lg border p-5 ${tone === "danger" ? "border-red-900 bg-red-950/30" : "border-slate-600 bg-slate-900"}`}>
      <h3 className="mb-4 text-base font-semibold text-slate-100">{title}</h3>
      <div className="space-y-4">{children}</div>
    </div>
  );
}
