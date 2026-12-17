"use client";

/**
 * Card #1018 L2b (mockup M1b rev 4, approved by the owner 12-16): "Discrepancies", the file's questions in a
 * window of their own over "Merge with file". The rows are the L2 step's, unchanged; the answers are a
 * DRAFT taken when the window opens: Save hands it back (gray until every row is answered), Cancel and
 * Escape drop it. A click on the dim area does nothing, and never reaches the Merge dialog's own overlay
 * (React passes clicks up the component tree). Only the list scrolls; title and buttons stay put.
 * The rules are in src/lib/merge-discrepancies.ts.
 */
import { useEffect, useRef, useState } from "react";
import { useEscape } from "@/lib/use-escape";
import { PairSelect } from "./pair-select";
import { dateColumnLabels } from "@/lib/merge-dialog-look";
import { NOT_KEPT_TEXT, conflictText, notKeptWhy, reconcileQ, reconcileRows, type KeptQuestions, type ReconcileState } from "@/lib/merge-reconcile";
import { discFooter } from "@/lib/merge-discrepancies";
import { MERGE_SKIP } from "@/lib/merge-skip";

type Asked = { text: string; normalized: string; cells: { sheet: string }[] };
export type DiscKept = Omit<KeptQuestions, "unknownCodes" | "unknownNames" | "headers"> & {
  unknownCodes?: readonly Asked[];
  unknownNames?: readonly Asked[];
  headers: readonly { sheet: string; headers: string[]; dateCols: number[] }[];
  columnChoices?: { counts: { id: string; label: string }[]; lists: { id: string; label: string }[] };
  mayRemember?: boolean;
  /** Card #1021: the server keeps every column answer for the file on Show (older servers omit it). */
  remembersColumns?: boolean;
};

/** Card #1018 L2: one question (mockup .q): text left, the menu right. */
const Q = "mt-2 flex flex-wrap items-center gap-x-[10px] gap-y-1 rounded-lg border border-[#334155] bg-[#0f172a] px-3 py-[10px] text-[13px] text-[#e2e8f0]";
/** Card #1018 L2: what the mockup leaves off the row (how many cells, which sheets), on hover instead. */
function cellsTitle(cells: number | null, sheets: readonly string[]): string {
  const parts: string[] = [];
  if (cells !== null) parts.push(`${cells} ${cells === 1 ? "cell" : "cells"}`);
  if (sheets.length > 0) parts.push(sheets.join(", "));
  return parts.join(" · ");
}
const copy = (a: ReconcileState): ReconcileState => ({ codes: { ...a.codes }, names: { ...a.names }, columns: { ...a.columns }, dateCols: { ...a.dateCols } });
const FOCUSABLE = "select:not([disabled]), button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex='-1'])";

export function MergeDiscrepanciesDialog({ kept, answers, staff, shiftTypes, rememberNote, onSave, onCancel }: {
  kept: DiscKept;
  answers: ReconcileState;
  staff: readonly { id: string; initials: string }[];
  shiftTypes: readonly { id: string; code: string; dedicatedColumn?: boolean }[];
  rememberNote: string | null;
  onSave: (draft: ReconcileState) => void;
  onCancel: () => void;
}) {
  // Taken once: a later change of `answers` never reaches an open window.
  const [draft, setDraft] = useState<ReconcileState>(() => copy(answers));
  const rows = reconcileRows(reconcileQ(kept), draft);
  const foot = discFooter(rows);
  const boxRef = useRef<HTMLDivElement | null>(null);
  useEscape(onCancel);

  // The first unanswered question has focus when the window opens (the L2 step's rule, review #7260).
  useEffect(() => {
    const box = boxRef.current;
    const el = box?.querySelector<HTMLSelectElement>('[data-answered="false"] select') ?? box?.querySelector<HTMLSelectElement>("select");
    el?.focus();
  }, []);

  /** Tab stays in the window: the page behind the Merge dialog is not inert. */
  const trap = (e: React.KeyboardEvent) => {
    if (e.key !== "Tab") return;
    const all = [...(boxRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    if (all.length === 0) return;
    const first = all[0], last = all[all.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };

  const put = <K extends keyof ReconcileState>(k: K, key: string, v: ReconcileState[K][string] | undefined) =>
    setDraft((d) => { const n = { ...d[k] } as Record<string, unknown>; if (v === undefined) delete n[key]; else n[key] = v; return { ...d, [k]: n }; });

  return (
    <div data-merge-disc-overlay className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50" onClick={(e) => e.stopPropagation()}>
      <div ref={boxRef} data-merge-disc role="dialog" aria-modal="true" aria-labelledby="merge-disc-title" onKeyDown={trap}
        className="flex max-h-[86vh] w-[500px] max-w-[92vw] flex-col rounded-xl border border-[#475569] bg-[#111827] text-[#e2e8f0] shadow-[0_24px_60px_rgba(0,0,0,.7)]">
        <h2 id="merge-disc-title" className="px-[22px] pb-1 pt-[18px] text-[18px] font-semibold">Discrepancies</h2>
        <p className="px-[22px] pb-1 pt-1.5 text-[13px] text-[#94a3b8]">Reconcile the following discrepancies:</p>
        <div data-merge-reconcile className="min-h-0 flex-1 overflow-y-auto px-[22px] pb-3">
          {rows.map((row) => {
            const why = notKeptWhy(row, draft, { mayRemember: !!kept.mayRemember, headers: kept.headers, remembersColumns: kept.remembersColumns });
            const note = why && why !== "no-permission" ? <span className="basis-full text-[12px] text-[#64748b]">{NOT_KEPT_TEXT[why]}</span> : null;
            if (row.kind === "shift" || row.kind === "staff") {
              const isShift = row.kind === "shift";
              const u = (isShift ? kept.unknownCodes : kept.unknownNames)?.find((x) => x.normalized === row.key);
              const value = (isShift ? draft.codes : draft.names)[row.key] ?? "";
              const options = [
                { value: "", label: "Choose…" },
                ...(isShift ? shiftTypes.map((t) => ({ value: t.id, label: t.code })) : staff.map((p) => ({ value: p.id, label: p.initials }))),
                { value: MERGE_SKIP, label: "Don't import" },
              ];
              return (
                <label key={`${row.kind}:${row.key}`} data-merge-row={row.kind} data-answered={row.answered} className={Q}>
                  <span>Pair {isShift ? "shift" : "staff"}</span>
                  <b title={cellsTitle(u ? u.cells.length : null, [...new Set((u?.cells ?? []).map((c) => c.sheet))])}>&quot;{row.text}&quot;</b>
                  <span>with</span>
                  <PairSelect value={value} none="" options={options} onChange={(v) => put(isShift ? "codes" : "names", row.key, v === "" ? undefined : v)} />
                  {note}
                </label>
              );
            }
            if (row.kind === "column") {
              const none = JSON.stringify("");
              const options = [
                { value: none, label: "Choose…" },
                ...staff.map((x) => ({ value: JSON.stringify({ kind: "staff", staffId: x.id }), label: x.initials })),
                ...shiftTypes.filter((x) => x.dedicatedColumn).map((x) => ({ value: JSON.stringify({ kind: "ded", shiftTypeId: x.id }), label: `${x.code} column` })),
                ...(kept.columnChoices?.lists ?? []).map((c) => ({ value: JSON.stringify({ kind: "agg", aggId: c.id }), label: `${c.label} list column` })),
                ...(kept.columnChoices?.counts ?? []).map((c) => ({ value: JSON.stringify({ kind: "count", countId: c.id }), label: `${c.label} count column` })),
                { value: JSON.stringify({ kind: "ignore" }), label: "Don't import" },
              ];
              return (
                <label key={`column:${row.key}`} data-merge-row="column" data-answered={row.answered} className={Q}>
                  <span>Pair column</span>
                  <b title={cellsTitle(null, row.sheets)}>&quot;{row.text}&quot;</b>
                  <span>with</span>
                  <PairSelect value={JSON.stringify(draft.columns[row.key] ?? "")} none={none} options={options} onChange={(s) => { const v = JSON.parse(s); put("columns", row.key, v === "" ? undefined : v); }} />
                  {row.conflict ? <span data-merge-conflict className="basis-full text-[12px] text-[#fbbf24]">{conflictText(row.conflict)}</span> : note}
                </label>
              );
            }
            // Date row (card #1018 L2): "Pair Date with [column ▾]": which of the sheet's columns holds the dates.
            const h = kept.headers.find((x) => x.sheet === row.key);
            const labels = h ? dateColumnLabels(h.headers, h.dateCols) : [];
            const options = [
              { value: "", label: "Choose…" },
              ...(h?.dateCols ?? []).map((c, i) => ({ value: String(c), label: labels[i] })),
            ];
            return (
              <label key={`date:${row.key}`} data-merge-row="date" data-answered={row.answered} className={Q}>
                <span>Pair</span><b>Date</b>{kept.headers.length > 1 && <span>on sheet &quot;{row.text}&quot;</span>}
                <span>with</span>
                <PairSelect value={draft.dateCols[row.key] === undefined ? "" : String(draft.dateCols[row.key])} none="" options={options} onChange={(v) => put("dateCols", row.key, v === "" ? undefined : Number(v))} />
              </label>
            );
          })}
          {rememberNote && <p className="mt-2 text-[12px] text-[#fbbf24]">{rememberNote}</p>}
          {!kept.mayRemember && <p className="mt-2 text-[12px] text-[#64748b]">Your pairings apply to this import only: remembering them needs permission to edit Settings.</p>}
        </div>
        <div data-merge-disc-foot className="flex items-center gap-2.5 border-t border-[#1e293b] px-[22px] pb-[18px] pt-[14px]">
          <button data-merge-disc-save type="button" disabled={foot.saveOff} onClick={() => onSave(draft)}
            className="rounded-lg bg-[#2563eb] px-4 py-[9px] text-[14px] font-semibold text-white hover:bg-[#1d4ed8] disabled:opacity-45 disabled:hover:bg-[#2563eb]">Save</button>
          <button data-merge-disc-cancel type="button" onClick={onCancel}
            className="rounded-lg bg-[#334155] px-4 py-[9px] text-[14px] font-medium text-[#e2e8f0] hover:bg-[#475569]">Cancel</button>
          {foot.text && <span data-merge-disc-left className="ml-auto text-[12px] text-[#64748b]">{foot.text}</span>}
        </div>
      </div>
    </div>
  );
}
