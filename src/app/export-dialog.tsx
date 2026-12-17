"use client";

// Card #655 (was the card #299 "Export year" dialog): export this month, a whole year or a
// range of whole months, as Excel, PDF or both, from the SAVED schedule. Export downloads the
// chosen files (card #308); no folder button (card #311).

import { useEffect, useMemo, useRef, useState } from "react";
import { useEscape } from "@/lib/use-escape";
import { BASE_PATH } from "@/lib/base-path";
import { exportFileNameError, nameForScope, type ExportNameTemplates } from "@/lib/export-filename";
import { browserExportEnv, downloadNameOf, runExport, startDownloads, type ExportOutcome } from "@/lib/save-export";
import {
  effectiveLayout, getReadyText, identifyWorkbook, requestGetPrepare, LAYOUT_KEY, NOT_KNOWN, originalForm, originalScopeError, parseExportLayout, readWaiting, requestOriginal,
  scopeDates, waitingWarning, type ExportLayout, type Waiting, type WorkbookId,
} from "@/lib/export-original";
import { sentController, sha256HexOf, type SentMeta } from "@/lib/sent-file-client";
import { useTimeZone } from "./time-zone-provider";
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
  /** Card #1030 S2: may this person import (the Import menu item's gate)? Only then is the original layout offered. */
  canEdit?: boolean;
  /** The workbook this visit's import holds (Import → Show on the schedule): its form carries the file, its id in
   *  YoSched and the column choices. Null when the page holds none. */
  heldWorkbook?: { form: () => FormData; label: string } | null;
  /** Opened from the File changes bar's ▾ "In the original file's layout…": that layout, whatever was remembered. */
  startLayout?: ExportLayout;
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

export function ExportDialog({ yearChoices, currentMonth, templates, prepare, onClose, canEdit = false, heldWorkbook = null, startLayout }: Props) {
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

  // Card #1030 S2: the layout. Remembered like the format (read after mount); the bar's ▾ opens with the original
  // layout whatever was remembered. Review #7396 W2: a person who may not import always gets YoSched's.
  const [layoutChoice, setLayoutChoice] = useState<ExportLayout>(startLayout ?? "yosched");
  useEffect(() => {
    if (startLayout) return;
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- storage is read after mount, never during render (card #343)
      setLayoutChoice(parseExportLayout(schedGet(localStorage, LAYOUT_KEY)));
    } catch {
      // storage unavailable: YoSched's layout
    }
  }, [startLayout]);
  const chooseLayout = (l: ExportLayout) => {
    setLayoutChoice(l);
    try {
      schedSet(localStorage, LAYOUT_KEY, l);
    } catch {
      // storage unavailable: the choice holds for this dialog only
    }
  };
  const layout = effectiveLayout(layoutChoice, canEdit);
  const original = layout === "original";

  // The workbook: the page's held one, or one picked here (a file or the workbook the spreadsheet sent). A picked
  // workbook is identified by the import's own file-months read; its answer applies only to that very file.
  const [picked, setPicked] = useState<{ file: File; id: WorkbookId | null } | null>(null);
  const pickSeq = useRef(0);
  const pickAbort = useRef<AbortController | null>(null);
  const pick = (f: File | null) => {
    const my = ++pickSeq.current;
    pickAbort.current?.abort();
    sentCtl.cancel();
    if (!f) { setPicked(null); return; }
    const ac = new AbortController();
    pickAbort.current = ac;
    setPicked({ file: f, id: null });
    identifyWorkbook((u, i) => fetch(u, i), f, ac.signal).then(
      (id) => { if (my === pickSeq.current && mounted.current) setPicked({ file: f, id }); },
      () => { /* aborted: a newer pick or close */ },
    );
  };
  const heldFileId = (() => {
    if (!heldWorkbook) return "";
    const v = heldWorkbook.form().get("fileId");
    return typeof v === "string" ? v : "";
  })();
  const useHeld = !!heldWorkbook && !picked;
  const workbook: { name: string; fileId: string | null; note: string | null; reading: boolean } | null = useHeld
    ? { name: heldWorkbook!.label, fileId: heldFileId || null, note: heldFileId ? "the workbook of this visit's import" : NOT_KNOWN, reading: false }
    : picked
      ? { name: picked.file.name, reading: picked.id === null,
          fileId: picked.id?.kind === "known" ? picked.id.fileId : null,
          note: picked.id === null ? "Reading the workbook…" : picked.id.kind === "known" ? `File in YoSched: ${picked.id.name}` : picked.id.kind === "new" ? NOT_KNOWN : picked.id.message }
      : null;
  const [sent, setSent] = useState<SentMeta | null>(null);
  const [sentBusy, setSentBusy] = useState(false);
  const [sentError, setSentError] = useState<string | null>(null);
  /** Made once; it keeps only React's state setters (card #1029 S2's reads of the sent workbook). */
  const [sentCtl] = useState(() => sentController((url, init) => fetch(url, init), { setSent, setBusy: setSentBusy, notice: setSentError, error: setSentError }));
  useEffect(() => {
    if (!original) return;
    void sentCtl.open();
    return () => sentCtl.dispose();
  }, [original, sentCtl]);

  // Review #7396 W1: the changes of this file still waiting anywhere in the chosen months (never only the dates
  // the grid shows); unknown when any month could not be read.
  const oScope = original ? originalScopeError(scope) : null;
  const scopeKey = JSON.stringify(scope);
  const waitFileId = original && !oScope ? workbook?.fileId ?? null : null;
  const [waiting, setWaiting] = useState<{ key: string; value: Waiting } | null>(null);
  const waitKey = waitFileId ? `${waitFileId}|${scopeKey}` : null;
  useEffect(() => {
    if (!waitKey || !waitFileId) return;
    const ac = new AbortController();
    const s = JSON.parse(scopeKey) as ExportScope;
    readWaiting((u, i) => fetch(u, i), s, waitFileId, ac.signal).then(
      (value) => { if (!ac.signal.aborted) setWaiting({ key: waitKey, value }); },
      () => { /* aborted: the file or the months changed, or the dialog closed */ },
    );
    return () => ac.abort();
  }, [waitKey, waitFileId, scopeKey]);
  const waitingNow = waitKey && waiting?.key === waitKey ? waiting.value : null;
  const warning = original ? waitingWarning(waitingNow) : null;

  // Card #1029 S3: "Prepare for Get from YoSched" is offered only for the very workbook the person's spreadsheet
  // sent (the same sha256 as the line above), so the old values the macro checks are what that workbook held.
  const { zone } = useTimeZone();
  // Memoized: form() may build a new FormData (and File) on every call.
  const wbBlob: Blob | null = useMemo(() => {
    if (!original) return null;
    if (useHeld) { const f = heldWorkbook!.form().get("file"); return f instanceof Blob ? f : null; }
    return picked?.file ?? null;
  }, [original, useHeld, heldWorkbook, picked]);
  const [wbSha, setWbSha] = useState<{ blob: Blob; sha: string } | null>(null);
  useEffect(() => {
    if (!wbBlob || !sent) return;
    let live = true;
    wbBlob.arrayBuffer().then(sha256HexOf).then(
      (sha) => { if (live) setWbSha({ blob: wbBlob, sha }); },
      () => { /* unreadable: no Prepare */ },
    );
    return () => { live = false; };
  }, [wbBlob, sent]);
  const isSentWorkbook = !!sent && !!wbBlob && wbSha?.blob === wbBlob && wbSha.sha === sent.sha256;
  const [getReady, setGetReady] = useState<{ text: string; hint: string | null; error: boolean } | null>(null);
  useEffect(() => () => { pickAbort.current?.abort(); }, []);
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

  const nameError = original ? null : exportFileNameError(nameState.name);
  const rangeError = original ? oScope : scopeError(scope);
  const canExport = !busy && !nameError && !rangeError && (!original || (!!workbook?.fileId && !!waitKey && waitingNow !== null));
  const canPrepareGet = canExport && original && isSentWorkbook;

  const onExport = () => {
    if (!canExport) return;
    if (original) { onExportOriginal(); return; }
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

  // Card #1030 S2: the workbook written again with YoSched's values, by the import's route. Everything it sends is
  // read at the click: the held form (or the picked file), its file id and the months.
  const onExportOriginal = () => {
    const fileId = workbook?.fileId;
    const dates = scopeDates(scope);
    if (!fileId || !dates) return;
    const form = originalForm({ held: useHeld ? heldWorkbook!.form() : null, file: useHeld ? null : picked?.file ?? null, fileId, dates });
    const token = ++runToken.current;
    const runScope = scope;
    const stale = () => !mounted.current || token !== runToken.current;
    const fail = (message: string) => showResult({ kind: "failed", message, saved: [], failed: [], retry: [], release: () => {} });
    setBusy(true);
    showResult(null);
    void (async () => {
      try {
        const ensured = await prepare(runScope);
        if (stale()) return;
        if (!ensured.ok) {
          if (ensured.message) fail(ensured.message);
          return;
        }
        const r = await requestOriginal((u, i) => fetch(u, i), form, (cd) => downloadNameOf(cd, "schedule"));
        if (stale()) return;
        if (!r.ok) { fail(r.message); return; }
        const out = startDownloads([{ name: r.name, mime: r.mime, bytes: r.bytes }], browserExportEnv(), stale);
        if (stale()) { out.release(); return; }
        showResult(out);
      } catch (e) {
        if (!stale()) fail(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        if (!stale()) setBusy(false);
      }
    })();
  };

  // Card #1029 S3: the same form as the original layout's export, read at the click; nothing is downloaded. The
  // export is recorded ("sent, not confirmed", stamped) and the macro's YoSchedGetFromYoSched writes it.
  const onPrepareGet = () => {
    const fileId = workbook?.fileId;
    const dates = scopeDates(scope);
    if (!canPrepareGet || !fileId || !dates) return;
    const form = originalForm({ held: useHeld ? heldWorkbook!.form() : null, file: useHeld ? null : picked?.file ?? null, fileId, dates });
    const token = ++runToken.current;
    const runScope = scope;
    const stale = () => !mounted.current || token !== runToken.current;
    setBusy(true);
    showResult(null);
    setGetReady(null);
    void (async () => {
      try {
        const ensured = await prepare(runScope);
        if (stale()) return;
        if (!ensured.ok) {
          if (ensured.message) setGetReady({ text: ensured.message, hint: null, error: true });
          return;
        }
        const r = await requestGetPrepare((u, i) => fetch(u, i), form);
        if (stale()) return;
        setGetReady(r.ok ? { ...getReadyText(r, zone), error: false } : { text: r.message, hint: null, error: true });
      } catch (e) {
        if (!stale()) setGetReady({ text: `Prepare failed: ${e instanceof Error ? e.message : String(e)}`, hint: null, error: true });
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
        <p className="text-xs text-slate-400">{original
          ? "Writes the saved schedule into a copy of a workbook YoSched imported before, in that workbook's own layout."
          : "Saves the saved schedule as an Excel workbook, a PDF or both, one month per sheet and page."}</p>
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
        {/* Card #1030 S2: only for a person who may import (review #7396 W2: the effective layout follows the same gate). */}
        {canEdit && (
          <fieldset data-export-layout className="space-y-2">
            <legend className="text-xs text-slate-400 mb-1">Layout</legend>
            {radio("export-layout", "yosched", !original, "YoSched's layout", () => chooseLayout("yosched"))}
            {radio("export-layout", "original", original, "In the original file's layout", () => chooseLayout("original"))}
          </fieldset>
        )}
        {original ? (
          <div data-export-workbook className="space-y-1 text-sm text-slate-300">
            <div className="flex items-center gap-2">
              <span className="w-20 shrink-0">Workbook</span>
              <span className="min-w-0 flex-1 truncate" title={workbook?.name}>{workbook ? workbook.name : "None chosen"}</span>
              <label className={`shrink-0 cursor-pointer ${buttonClass("secondary", "small")}`}>
                Choose…
                <input type="file" aria-label="Choose the workbook" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="sr-only"
                  disabled={busy} onChange={(e) => pick(e.target.files?.[0] ?? null)} />
              </label>
            </div>
            {workbook?.note && <p data-export-workbook-note className={`text-xs ${workbook.fileId || workbook.reading ? "text-slate-500" : "text-red-400"}`}>{workbook.note}</p>}
            {sent && (
              <p data-export-sent className="flex items-center gap-2 text-xs text-slate-400">
                <span className="min-w-0 truncate" title={sent.name}>Sent from your spreadsheet: <span className="text-slate-300">{sent.name}</span></span>
                <button type="button" data-export-sent-use className={`ml-auto shrink-0 ${buttonClass("secondary", "small")}`} disabled={busy || sentBusy}
                  onClick={() => void sentCtl.take(sent, pick)}>{sentBusy ? "Loading…" : "Use it"}</button>
              </p>
            )}
            {sentError && <p className="text-xs text-amber-300">{sentError}</p>}
            {waitKey && waitingNow === null && <p className="text-xs text-slate-500" role="status">Checking for file changes still waiting…</p>}
            {warning && <p data-export-waiting role="alert" className="text-xs text-amber-300">{warning}</p>}
          </div>
        ) : (
        <fieldset className="flex items-center gap-4">
          <legend className="text-xs text-slate-400 mb-1">Format</legend>
          {radio("export-format", "xlsx", format === "xlsx", "Excel", () => chooseFormat("xlsx"))}
          {radio("export-format", "pdf", format === "pdf", "PDF", () => chooseFormat("pdf"))}
          {radio("export-format", "both", format === "both", "Both", () => chooseFormat("both"))}
        </fieldset>
        )}
        {original ? (
          <p className="text-xs text-slate-500">The copy is named by the file name pattern in Settings › File Import.</p>
        ) : (<>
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
        </>)}
        <p className="text-xs text-slate-500">{"Export saves to the browser's Downloads folder. To choose the folder each time, turn on \"Ask where to save each file\" in the browser's settings."}</p>
        {busy && <p className="text-xs text-slate-300" role="status">Exporting…</p>}
        {getReady && (
          <div data-export-get-ready role="status" className={`text-xs space-y-1 ${getReady.error ? "text-red-400" : "text-emerald-400"}`}>
            <p>{getReady.text}</p>
            {getReady.hint && <p className="text-amber-300">{getReady.hint}</p>}
          </div>
        )}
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
          {original && isSentWorkbook && (
            <button type="button" data-export-prepare-get onClick={onPrepareGet} disabled={!canPrepareGet}
              title="Your spreadsheet's macro (YoSchedGetFromYoSched) writes these cells into the workbook it sent, saves it and marks it as saved."
              className="px-3 py-1.5 text-xs bg-slate-700 hover:bg-slate-600 disabled:opacity-40 rounded text-slate-200">Prepare for Get from YoSched</button>
          )}
          <button type="button" onClick={() => onExport()} disabled={!canExport} className="px-3 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 disabled:opacity-40 rounded text-white">{warning ? "Export anyway" : "Export"}</button>
        </div>
      </div>
    </div>
  );
}
