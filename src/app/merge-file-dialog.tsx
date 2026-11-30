"use client";

/**
 * Card #611 slice 4: Schedule › Merge with a file. Choose a file and the dates; YoSched reads and
 * matches the file and compares it with the schedule and the last agreed values. Every
 * difference is listed with its starting pick and its warnings. Read only: nothing is saved yet
 * (applying the picks comes next). Every reply is bound to the request that asked for it; a
 * change to the file, dates, file name, mapping or picks makes a pending reply stale.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useEscape } from "@/lib/use-escape";
import { bulkPick, placedValue, type ReviewPick, type HardWarning } from "@/lib/merge-review";
import type { DiffRow } from "@/lib/merge-file-diff";
import { newWarnings, type GridCell } from "./merge-soft-warnings";

type Row = DiffRow & { pick: ReviewPick; version: string | null; locked: boolean; warnings: HardWarning[] };
type Review = {
  fileHash: string;
  layout: { source: string; why?: string; name?: string | null; sheets?: string[] | null };
  headers: { sheet: string; headerRow: number; headers: string[]; dateCols: number[] }[];
  flags: { code: string; message: string }[];
  staffWithoutColumn: string[];
  unmatched: { sheet: string; col: number; header: string; reason: string }[];
  listColumnsCompared: boolean;
  rows: Row[];
  countDiffs: { countId: string; date: string; file: number; yosched: number }[];
  live: { staffId: string; date: string; shiftTypeId: string; isLocked: boolean }[];
};
type Start = { range: { start: string; end: string } | null; files: { id: string; name: string }[]; today: string };
type Person = { id: string; initials: string };
type ShiftLite = { id: string; code: string; dedicatedColumn?: boolean };

const CLASS_LABELS: Record<DiffRow["class"], string> = {
  "yosched-only": "Changed only in YoSched",
  "file-only": "Changed only in the file",
  conflict: "Changed on both sides",
  "first-sync": "First merge (nothing agreed yet)",
  "file-blank": "Blank in the file",
  "in-file-conflict": "The file disagrees with itself",
};
const INPUT = "bg-slate-800 border border-slate-600 rounded px-2 py-1 text-sm text-slate-100 disabled:opacity-50";
const BTN = "px-3 py-1.5 text-xs rounded disabled:opacity-40";
const pickId = (p: ReviewPick) => (typeof p === "object" ? `option:${p.option}` : p);
const pickFrom = (v: string): ReviewPick => (v.startsWith("option:") ? { option: Number(v.slice(7)) } : (v as ReviewPick));

export function MergeFileDialog({ onClose, staff, shiftTypes, checkCell }: {
  onClose: () => void;
  staff: readonly Person[];
  shiftTypes: readonly ShiftLite[];
  /** The grid's own cell checks (checkCellWarnings), as messages, for a proposed grid. */
  checkCell: (staffId: string, date: string, map: ReadonlyMap<string, GridCell>) => string[];
}) {
  const [start, setStart] = useState<Start | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [range, setRange] = useState({ start: "", end: "" });
  const [fileId, setFileId] = useState("");
  const [columns, setColumns] = useState<Record<string, unknown>>({});
  const [dateCols, setDateCols] = useState<Record<string, number>>({});
  const [review, setReview] = useState<Review | null>(null);
  const [picks, setPicks] = useState<Record<string, ReviewPick>>({});
  const [checkedPicks, setCheckedPicks] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [classFilter, setClassFilter] = useState<string>("");
  const seq = useRef(0);
  const abort = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; abort.current?.abort(); }, []);

  const close = () => { abort.current?.abort(); onClose(); };
  useEscape(close);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const r = await fetch("/api/schedule/merge/start");
        const b = await r.json().catch(() => null);
        if (!live || !mounted.current) return;
        if (!r.ok) { setError(b?.error ?? `The server answered ${r.status}.`); return; }
        setStart(b as Start);
        if (b.range) setRange(b.range);
      } catch (e) {
        if (live && mounted.current) setError(e instanceof Error ? e.message : "Could not open the merge.");
      }
    })();
    return () => { live = false; };
  }, []);

  /** Any change to what the review was made from: drop a pending reply and the shown review. */
  const invalidate = useCallback(() => {
    seq.current++;
    abort.current?.abort();
    setBusy(false);
    setReview(null);
  }, []);

  async function post(withPicks: boolean) {
    if (!file || !range.start || !range.end) return;
    const my = ++seq.current;
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    const form = new FormData();
    form.set("file", file, file.name);
    form.set("rangeStart", range.start);
    form.set("rangeEnd", range.end);
    form.set("fileId", fileId);
    if (Object.keys(columns).length) form.set("columns", JSON.stringify(columns));
    if (Object.keys(dateCols).length) form.set("dateCols", JSON.stringify(dateCols));
    if (withPicks) form.set("picks", JSON.stringify(picks));
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/schedule/merge/review", { method: "POST", body: form, signal: ac.signal });
      const b = await r.json().catch(() => null);
      if (my !== seq.current || !mounted.current) return; // a later change made this reply stale
      if (!r.ok) { setError(b?.error ?? `The server answered ${r.status}.`); return; }
      const rv = b as Review;
      const next: Record<string, ReviewPick> = {};
      for (const row of rv.rows) next[`${row.staffId}|${row.date}`] = row.pick;
      setReview(rv);
      setPicks(next);
      setCheckedPicks(JSON.stringify(next));
    } catch (e) {
      if (my === seq.current && mounted.current && !(e instanceof DOMException && e.name === "AbortError")) {
        setError(e instanceof Error ? e.message : "The review failed.");
      }
    } finally {
      if (my === seq.current && mounted.current) setBusy(false);
    }
  }

  const initials = useCallback((id: string) => staff.find((s) => s.id === id)?.initials ?? "?", [staff]);
  const code = useCallback((id: string | null) => (id ? shiftTypes.find((s) => s.id === id)?.code ?? "?" : "—"), [shiftTypes]);

  // The everyday warnings, on the whole proposed schedule, recomputed on every pick change.
  const soft = useMemo(() => {
    if (!review) return new Map<string, string[]>();
    const live = new Map<string, GridCell>(review.live.map((c) => [`${c.staffId}:${c.date}`, { shiftTypeId: c.shiftTypeId, code: code(c.shiftTypeId) }]));
    const changes = review.rows.flatMap((r) => {
      const p = placedValue(r, picks[`${r.staffId}|${r.date}`] ?? "ask");
      return p.change ? [{ staffId: r.staffId, date: r.date, shiftTypeId: p.shiftTypeId }] : [];
    });
    return newWarnings(live, changes, checkCell, (id) => code(id));
  }, [review, picks, checkCell, code]);

  const hardStale = review !== null && JSON.stringify(picks) !== checkedPicks;
  /** A pick change makes a pending Check again stale: its reply would overwrite newer picks. */
  const cancelCheck = () => { seq.current++; abort.current?.abort(); setBusy(false); };
  const setPick = (row: Row, p: ReviewPick) => { cancelCheck(); setPicks((all) => ({ ...all, [`${row.staffId}|${row.date}`]: p })); };
  const setAll = (rows: readonly Row[], p: "ask" | "yosched" | "file" | "skip") => {
    cancelCheck();
    setPicks((all) => {
      const next = { ...all };
      for (const r of rows) {
        const k = `${r.staffId}|${r.date}`;
        if (p === "file" && r.warnings.some((w) => w.blocking)) continue;
        next[k] = bulkPick(r, all[k] ?? "ask", p);
      }
      return next;
    });
  };

  const rows = review ? review.rows.filter((r) => !classFilter || r.class === classFilter) : [];
  const twoDateSheets = review ? review.headers.filter((h) => h.dateCols.length > 1) : [];

  return (
    <div data-print-hide className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={close}>
      <div className="bg-slate-900 border border-slate-700 rounded-lg w-[min(72rem,95vw)] max-h-[90vh] overflow-y-auto p-5 space-y-4" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Merge with a file">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-slate-100">Merge with a file</h2>
          <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} onClick={close}>Close</button>
        </div>
        <p className="text-xs text-slate-400">Compare the schedule with an Excel or CSV file. Nothing is saved yet: this shows every difference and what each would bring.</p>

        <div className="flex flex-wrap items-end gap-3 text-sm text-slate-300">
          <label className="flex flex-col gap-1">File
            <input type="file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="text-xs"
              onChange={(e) => { invalidate(); setColumns({}); setDateCols({}); setFile(e.target.files?.[0] ?? null); }} />
          </label>
          <label className="flex flex-col gap-1">From
            <input type="date" className={INPUT} value={range.start} onChange={(e) => { invalidate(); setRange({ ...range, start: e.target.value }); }} />
          </label>
          <label className="flex flex-col gap-1">To
            <input type="date" className={INPUT} value={range.end} onChange={(e) => { invalidate(); setRange({ ...range, end: e.target.value }); }} />
          </label>
          <label className="flex flex-col gap-1">Which file is this?
            <select className={INPUT} value={fileId} onChange={(e) => { invalidate(); setFileId(e.target.value); }}>
              <option value="">A file not merged before</option>
              {(start?.files ?? []).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
            </select>
          </label>
          <button type="button" className={`${BTN} bg-blue-600 text-white`} disabled={!file || !range.start || !range.end || busy} onClick={() => void post(false)}>
            {busy ? "Reading…" : "Compare"}
          </button>
        </div>
        {error && <p className="text-sm text-red-400">{error}</p>}

        {review && (
          <div className="space-y-3">
            {review.layout.source === "saved" && review.layout.why !== "one" && (
              <p className="text-xs text-slate-400">
                {review.layout.why === "sheets-differ" ? `The sheets have different columns (${(review.layout.sheets ?? []).join(", ")}), so no saved layout was used.`
                  : review.layout.why === "two-match" ? "Two saved layouts fit this file, so neither was used."
                  : "No saved layout fits this file; columns were matched by their headers."}
              </p>
            )}
            {review.layout.why === "one" && <p className="text-xs text-slate-400">Using the saved layout &quot;{review.layout.name}&quot;.</p>}
            {!review.listColumnsCompared && <p className="text-xs text-slate-500">List columns are not compared yet; they are never merged.</p>}
            <p className="text-xs text-slate-500">Not checked yet in this preview: day staffing, pay-period hours and shift counts. They will be checked before anything is applied.</p>

            {twoDateSheets.map((h) => (
              <label key={h.sheet} className="flex items-center gap-2 text-sm text-amber-300">
                &quot;{h.sheet}&quot; has more than one date column. The dates are in
                <select className={INPUT} value={dateCols[h.sheet] ?? ""} onChange={(e) => { const v = e.target.value; invalidate(); setDateCols((d) => { const n = { ...d }; if (v === "") delete n[h.sheet]; else n[h.sheet] = Number(v); return n; }); }}>
                  <option value="">Choose…</option>
                  {h.dateCols.map((c) => <option key={c} value={c}>column {c + 1} ({h.headers[c]})</option>)}
                </select>
              </label>
            ))}
            {twoDateSheets.length > 0 && <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} disabled={busy} onClick={() => void post(false)}>Compare again</button>}

            {review.unmatched.length > 0 && (
              <div className="text-sm text-slate-300 space-y-1">
                <p className="text-amber-300">Columns YoSched could not match:</p>
                {review.unmatched.map((u) => (
                  <label key={`${u.sheet}|${u.col}`} className="flex items-center gap-2">
                    <span className="w-48 truncate">&quot;{u.header}&quot; ({u.sheet})</span>
                    <select className={INPUT} value={JSON.stringify(columns[u.header] ?? "")} onChange={(e) => { const v = JSON.parse(e.target.value); invalidate(); setColumns((c) => { const n = { ...c }; if (v === "") delete n[u.header]; else n[u.header] = v; return n; }); }}>
                      <option value={JSON.stringify("")}>Leave unmatched</option>
                      <option value={JSON.stringify({ kind: "ignore" })}>Ignore this column</option>
                      {staff.map((s) => <option key={s.id} value={JSON.stringify({ kind: "staff", staffId: s.id })}>{s.initials}</option>)}
                      {shiftTypes.filter((s) => s.dedicatedColumn).map((s) => <option key={s.id} value={JSON.stringify({ kind: "ded", shiftTypeId: s.id })}>{s.code} column</option>)}
                    </select>
                  </label>
                ))}
                <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} disabled={busy || Object.keys(columns).length === 0} onClick={() => void post(false)}>Compare with these columns</button>
              </div>
            )}

            {review.flags.length > 0 && (
              <details className="text-xs text-slate-400">
                <summary className="cursor-pointer text-amber-300">{review.flags.length} thing{review.flags.length === 1 ? "" : "s"} in the file to look at</summary>
                <ul className="list-disc pl-5 mt-1 space-y-0.5">{review.flags.map((f, i) => <li key={i}>{f.message}</li>)}</ul>
              </details>
            )}
            {review.staffWithoutColumn.length > 0 && <p className="text-xs text-slate-400">No column of their own in the file: {review.staffWithoutColumn.map(initials).join(", ")}.</p>}

            <div className="flex flex-wrap items-center gap-2 text-sm text-slate-300">
              <span>{review.rows.length} difference{review.rows.length === 1 ? "" : "s"}</span>
              <select className={INPUT} value={classFilter} onChange={(e) => setClassFilter(e.target.value)}>
                <option value="">All kinds</option>
                {Object.entries(CLASS_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
              <span className="text-slate-500">Set the shown rows to</span>
              {(["yosched", "file", "skip", "ask"] as const).map((p) => (
                <button key={p} type="button" className={`${BTN} bg-slate-700 text-slate-200`} onClick={() => setAll(rows, p)}>
                  {p === "yosched" ? "YoSched's" : p === "file" ? "the file's" : p === "skip" ? "skip" : "ask"}
                </button>
              ))}
              <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} disabled={!hardStale || busy} onClick={() => void post(true)}>Check again</button>
              {hardStale && <span className="text-xs text-amber-400">Picks changed: press Check again to recheck locks, eligibility, day limits and followers.</span>}
            </div>

            <table className="w-full text-xs text-slate-300 border-collapse">
              <thead className="text-slate-400">
                <tr><th className="text-left p-1">Person</th><th className="text-left p-1">Date</th><th className="p-1">YoSched</th><th className="p-1">File</th><th className="p-1">Agreed</th><th className="text-left p-1">Kind</th><th className="p-1">Pick</th><th className="text-left p-1">Warnings</th></tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const k = `${r.staffId}|${r.date}`;
                  const p = picks[k] ?? "ask";
                  const blocked = r.warnings.some((w) => w.blocking);
                  const fileText = r.class === "in-file-conflict"
                    ? (r.fileOptions ?? []).map((o) => (o.kind === "shift" ? code(o.shiftTypeId) : "none")).join(" / ")
                    : r.file ? (r.file.kind === "shift" ? code(r.file.shiftTypeId) : "none") : "blank";
                  return (
                    <tr key={k} className="border-t border-slate-800">
                      <td className="p-1">{initials(r.staffId)}</td>
                      <td className="p-1">{r.date}</td>
                      <td className="p-1 text-center">{code(r.yosched)}</td>
                      <td className="p-1 text-center">{fileText}</td>
                      <td className="p-1 text-center">{r.baseline === undefined ? "none yet" : code(r.baseline)}</td>
                      <td className="p-1">{CLASS_LABELS[r.class]}</td>
                      <td className="p-1">
                        <select className={INPUT} value={pickId(p)} onChange={(e) => setPick(r, pickFrom(e.target.value))}>
                          <option value="ask">Ask</option>
                          <option value="yosched">YoSched&apos;s</option>
                          {r.class !== "in-file-conflict" && r.file && <option value="file" disabled={blocked}>The file&apos;s</option>}
                          {r.class === "in-file-conflict" && (r.fileOptions ?? []).map((o, i) => (
                            <option key={i} value={`option:${i}`} disabled={blocked}>{o.kind === "shift" ? code(o.shiftTypeId) : "none"}</option>
                          ))}
                          <option value="skip">Skip</option>
                        </select>
                      </td>
                      <td className="p-1">
                        {r.warnings.map((w, i) => <div key={`h${i}`} className={w.blocking ? "text-red-400" : hardStale ? "text-slate-500" : "text-amber-300"}>{w.message}</div>)}
                        {(soft.get(k) ?? []).map((m, i) => <div key={`s${i}`} className="text-amber-200">{m}</div>)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {review.countDiffs.length > 0 && (
              <p className="text-xs text-slate-400">{review.countDiffs.length} count{review.countDiffs.length === 1 ? "" : "s"} in the file differ from YoSched&apos;s; counts are worked out again from the schedule, never imported.</p>
            )}
            <p className="text-xs text-slate-500">Applying the picks comes in the next update.</p>
          </div>
        )}
      </div>
    </div>
  );
}
