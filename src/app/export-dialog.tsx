"use client";

// Card #655 (was the card #299 "Export year" dialog): export this month, a whole year or a
// range of whole months, as Excel, PDF or both, from the SAVED schedule. Export downloads the
// chosen files (card #308); no folder button (card #311).

import { useEffect, useRef, useState } from "react";
import { useEscape } from "@/lib/use-escape";
import { BASE_PATH } from "@/lib/base-path";
import { exportFileNameError, nameForScope, type ExportNameTemplates } from "@/lib/export-filename";
import { browserExportEnv, runExport, type ExportOutcome } from "@/lib/save-export";
import { buildExportFiles, fetchPdfFonts } from "@/lib/export-year-files";
import { formatFiles, MONTH_NAMES, parseExportFormat, scopeError, scopeLabel, scopeMonths, EXPORT_RANGE_MAX, type ExportFormat, type ExportScope } from "@/lib/export-scope";
import type { ExportScheduleInput } from "@/lib/print-month-model";
import type { ExportPrep } from "@/lib/auto-version-flow";
import type { YearMonth } from "@/lib/auto-version";
import { schedGet, schedSet } from "@/lib/sched-storage";
import { buttonClass } from "@/components/ui/button";

const FORMAT_KEY = "yosched.exportFormat";
type Kind = ExportScope["kind"];

type Props = {
  yearChoices: number[];
  /** The month on screen when Export was chosen (frozen at the click). */
  currentMonth: YearMonth;
  /** Settings templates per kind; null = the built-in default. */
  templates: ExportNameTemplates;
  /** Card #312: freezes the saved schedule at the click, then saves versions for the scope's
   *  changed months (per the Settings choice) and returns that frozen input. */
  prepare: (scope: ExportScope) => Promise<ExportPrep<ExportScheduleInput>>;
  onClose: () => void;
};

const SELECT = "bg-slate-900 border border-slate-600 rounded px-2 py-1 text-sm text-slate-100 disabled:opacity-50";

function MonthYearPicker({ label, value, years, disabled, onChange }: { label: string; value: YearMonth; years: number[]; disabled: boolean; onChange: (v: YearMonth) => void }) {
  return (
    <span className="flex items-center gap-2">
      <select aria-label={`${label} month`} value={value.month} disabled={disabled} onChange={(e) => onChange({ ...value, month: Number(e.target.value) })} className={SELECT}>
        {MONTH_NAMES.map((m, i) => <option key={m} value={i}>{m}</option>)}
      </select>
      <select aria-label={`${label} year`} value={value.year} disabled={disabled} onChange={(e) => onChange({ ...value, year: Number(e.target.value) })} className={SELECT}>
        {years.map((y) => <option key={y} value={y}>{y}</option>)}
      </select>
    </span>
  );
}

export function ExportDialog({ yearChoices, currentMonth, templates, prepare, onClose }: Props) {
  const [kind, setKind] = useState<Kind>("month");
  const [year, setYear] = useState(currentMonth.year);
  const [from, setFrom] = useState<YearMonth>(currentMonth);
  const [to, setTo] = useState<YearMonth>(currentMonth);
  const [format, setFormat] = useState<ExportFormat>("both");
  const scope: ExportScope = kind === "month" ? { kind, ...currentMonth } : kind === "year" ? { kind, year } : { kind, from, to };
  // The name follows the scope (from the Settings templates) until the user types their own.
  const [typed, setTyped] = useState<string | null>(null);
  const nameState = typed === null ? nameForScope({ name: "", edited: false }, templates, scope) : { name: typed, edited: true };
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ExportOutcome | null>(null);
  const mounted = useRef(true);
  const runToken = useRef(0);
  const resultRef = useRef<ExportOutcome | null>(null);
  const years = [...new Set([...yearChoices, currentMonth.year, year, from.year, to.year])].sort((a, b) => b - a);

  // The remembered format: read after mount (never during render), and a blocked or broken
  // storage just means "both".
  useEffect(() => {
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- storage is read after mount, never during render (card #343)
      setFormat(parseExportFormat(schedGet(localStorage, FORMAT_KEY)));
    } catch {
      // storage unavailable: keep the default
    }
  }, []);
  const chooseFormat = (f: ExportFormat) => {
    setFormat(f);
    try {
      schedSet(localStorage, FORMAT_KEY, f);
    } catch {
      // storage unavailable: the choice holds for this dialog only
    }
  };

  // Retry links hold object URLs: free them on unmount and when a new result replaces them.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      resultRef.current?.release();
    };
  }, []);
  const showResult = (r: ExportOutcome | null) => {
    resultRef.current?.release();
    resultRef.current = r;
    setResult(r);
  };

  const close = () => { if (!busy) onClose(); };
  useEscape(close);

  const nameError = exportFileNameError(nameState.name);
  const rangeError = scopeError(scope);
  const canExport = !busy && !nameError && !rangeError;

  const onExport = () => {
    if (!canExport) return;
    const token = ++runToken.current;
    const runScope = scope;
    const runFormat = format;
    const months = scopeMonths(runScope);
    const name = nameState.name;
    const now = new Date();
    const stale = () => !mounted.current || token !== runToken.current;
    const fail = (message: string) => showResult({ kind: "failed", message, saved: [], failed: [], retry: [], release: () => {} });
    setBusy(true);
    showResult(null);
    // Card #312: prepare() freezes the input synchronously, then may wait for the server
    // to save versions; the files are built from that frozen input only.
    void (async () => {
      try {
        const ensured = await prepare(runScope);
        if (stale()) return;
        if (!ensured.ok) {
          if (ensured.message) fail(ensured.message);
          return;
        }
        const input = ensured.input;
        const r = await runExport(name, () => buildExportFiles(input, months, now, () => fetchPdfFonts(BASE_PATH, input.printLayout.pdfFont), runFormat), browserExportEnv(), runFormat, stale);
        if (stale()) { r.release(); return; }
        showResult(r);
      } catch (e) {
        if (!stale()) fail(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        if (!stale()) setBusy(false);
      }
    })();
  };

  const tone = result?.kind === "saved" || result?.kind === "downloads" ? "text-emerald-400" : result?.kind === "cancelled" ? "text-slate-400" : "text-red-400";
  const radio = (group: string, value: string, checked: boolean, label: string, onPick: () => void) => (
    <label key={value} className="flex items-center gap-2 text-sm text-slate-300">
      <input type="radio" name={group} value={value} checked={checked} disabled={busy} onChange={onPick} />
      {label}
    </label>
  );
  const files = formatFiles(format).map((k) => `${nameState.name}.${k}`);

  return (
    <div data-print-hide className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={close}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-title"
        onClick={(e) => e.stopPropagation()}
        className="bg-slate-800 border border-slate-600 rounded-lg shadow-2xl w-[480px] max-w-[calc(100vw-2rem)] p-5 space-y-4"
      >
        <h2 id="export-title" className="text-sm font-semibold text-slate-200">Export</h2>
        <p className="text-xs text-slate-400">Saves the saved schedule as an Excel workbook, a PDF or both, one month per sheet and page.</p>
        <fieldset className="space-y-2">
          <legend className="text-xs text-slate-400 mb-1">What</legend>
          {radio("export-what", "month", kind === "month", `This month (${scopeLabel({ kind: "month", ...currentMonth })})`, () => setKind("month"))}
          <div className="flex items-center gap-3">
            {radio("export-what", "year", kind === "year", "A whole year", () => setKind("year"))}
            <select aria-label="Year" value={year} disabled={busy || kind !== "year"} onChange={(e) => setYear(Number(e.target.value))} className={SELECT}>
              {years.map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
          </div>
          {radio("export-what", "range", kind === "range", `A range (up to ${EXPORT_RANGE_MAX} months)`, () => setKind("range"))}
          {kind === "range" && (
            <div className="pl-6 space-y-2 text-sm text-slate-300">
              <div className="flex items-center gap-2"><span className="w-10">From</span><MonthYearPicker label="From" value={from} years={years} disabled={busy} onChange={setFrom} /></div>
              <div className="flex items-center gap-2"><span className="w-10">To</span><MonthYearPicker label="To" value={to} years={years} disabled={busy} onChange={setTo} /></div>
            </div>
          )}
          {rangeError && <p className="text-xs text-red-400">{rangeError}</p>}
        </fieldset>
        <fieldset className="flex items-center gap-4">
          <legend className="text-xs text-slate-400 mb-1">Format</legend>
          {radio("export-format", "xlsx", format === "xlsx", "Excel", () => chooseFormat("xlsx"))}
          {radio("export-format", "pdf", format === "pdf", "PDF", () => chooseFormat("pdf"))}
          {radio("export-format", "both", format === "both", "Both", () => chooseFormat("both"))}
        </fieldset>
        <label className="flex items-center gap-3 text-sm text-slate-300">
          <span className="w-20">File name</span>
          <input
            type="text"
            aria-label="File name"
            value={nameState.name}
            maxLength={120}
            disabled={busy}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") onExport(); }}
            className="flex-1 min-w-0 bg-slate-900 border border-slate-600 rounded px-2 py-1 text-sm text-slate-100 disabled:opacity-50"
          />
        </label>
        <p className="text-xs text-slate-500">{nameError ? <span className="text-red-400">{nameError}</span> : <>Saves {files.join(" and ")}</>}</p>
        <p className="text-xs text-slate-500">{"Export downloads to the browser's download folder. To choose the folder each time, turn on \"Ask where to save each file\" in the browser's download settings."}</p>
        {busy && <p className="text-xs text-slate-300" role="status">Exporting…</p>}
        {result && (
          <div role="status" className={`text-xs ${tone} space-y-1`}>
            <p>{result.message}</p>
            {result.retry.length > 0 && (
              <p className="flex flex-wrap gap-3">
                {result.retry.map((r) => (
                  <a key={r.name} href={r.url} download={r.name} className={buttonClass("secondary", "small")}>{r.name}</a>
                ))}
              </p>
            )}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={close} disabled={busy} className="px-3 py-1.5 text-xs bg-slate-700 hover:bg-slate-600 disabled:opacity-40 rounded text-slate-300">Close</button>
          <button type="button" onClick={() => onExport()} disabled={!canExport} className="px-3 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 disabled:opacity-40 rounded text-white">Export</button>
        </div>
      </div>
    </div>
  );
}
