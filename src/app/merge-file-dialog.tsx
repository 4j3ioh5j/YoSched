"use client";

/**
 * Card #611 slice 4: Schedule › Merge with a file. Choose a file and the months; YoSched reads and
 * matches the file and compares it with the schedule and the last agreed values. Card #993 P5-3:
 * "Show on schedule" is the one way in: the file's changes go onto the schedule (FM), to approve or
 * reject there, and Show records where the file already agrees (P5-1). The second screen (the pick
 * table and Apply) is gone; its downloads, history and details are under More ▾. Every reply is bound
 * to the request that asked for it; a change to the file, months, file name or mapping makes a
 * pending reply stale.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useEscape } from "@/lib/use-escape";
import MergePairingsDialog from "./merge-pairings-dialog";
import { browserExportEnv, startDownloads, type ExportOutcome } from "@/lib/save-export";
import { MergeHistoryDialog } from "./merge-history";
import type { ReviewPick } from "@/lib/merge-review";
import type { DiffRow } from "@/lib/merge-file-diff";
import { buttonClass } from "@/components/ui/button";
import type { ExportPreview } from "@/lib/merge-export-diff";
import { changesWord } from "@/lib/merge-preview-text";
import { MAX_RANGE_DAYS, chipMonths, clickChip, inSpan, monthLabel, parseYmList, sameYm, spanOf, spanRange, tooLong, wholeMonthsSpan, yearChoices, yearRange, ymKey, type Span, type Ym } from "@/lib/merge-months";
import { afterStage, agreedRecorded, makeStageKeys, mayStage, moreMenuReads, mustAnswer, needText, needsAnswer } from "@/lib/merge-show-now";
import { parseIdentity, resolveIdentity, type FileChoice, type IdentReply } from "@/lib/merge-file-name";
import { chipDim, exportBox, fileBadge, importMeta, dateColumnLabels, pairSelectText, pairingsCountOf } from "@/lib/merge-dialog-look";
import { MergeMoreMenu, type MoreItem } from "./merge-more-menu";
import { useSchedHref } from "./schedule-providers";
import { useTimeZone } from "./time-zone-provider";
import { keepPickedNames, listsOnlyText, noColumnText, type NoColumn, type OnlyInLists } from "@/lib/merge-dialog-text";
import { NOT_KEPT_TEXT, conflictText, duplicateVerdicts, footerText, forgetChangedPairings, notKeptWhy, pairingsToRemember, reconcileRows, rowsLeft, type ChangedPairing, type ReconcileInput } from "@/lib/merge-reconcile";
import { MERGE_SKIP } from "@/lib/merge-skip";

type Warning = { kind: string; id: string; blocking: boolean; message: string };
type UnknownCode = { text: string; normalized: string; cells: { sheet: string; row: number; col: number }[] };
type Row = DiffRow & { pick: ReviewPick; version: string | null; locked: boolean; warnings: Warning[]; sent?: { exportId: string; exportedAt: string } | null };
type Review = {
  fileHash: string;
  /** Card #648: differences dropped because this file's same proposal was rejected before. */
  rejectedEarlier?: number;
  layout: { source: string; why?: string; name?: string | null; sheets?: string[] | null };
  headers: { sheet: string; headerRow: number; headers: string[]; dateCols: number[] }[];
  flags: { code: string; message: string }[];
  staffWithoutColumn: NoColumn[];
  /** Card #627 (older servers omit these). */
  staffOnlyInLists?: OnlyInLists[];
  columnChoices?: { counts: { id: string; label: string }[]; lists: { id: string; label: string }[] };
  staffAliases?: Record<string, string[]>;
  mayRemember?: boolean;
  sheets?: { name: string }[];
  unmatched: { sheet: string; col: number; header: string; reason: string }[];
  listColumnsCompared: boolean;
  /** Card #624: false while a sheet waits for its date column (older servers omit it: compared). */
  compared?: boolean;
  listDiffs?: { aggId: string; date: string; onlyInFile: string[]; onlyInYoSched: string[]; unknown: string[]; text: string }[];
  rows: Row[];
  /** Card #631: differences in columns Settings do not import (shown only), and what the review
   *  imported (sent back with Apply; older servers omit these). */
  staffShown?: { staffId: string; date: string; file: string; yosched: string | null }[];
  dedShown?: { shiftTypeId: string; date: string; onlyInFile: string[]; onlyInYoSched: string[]; unknown: string[]; text: string }[];
  importKey?: string;
  /** Card #629 slice 2: texts no shift code matched, and each shift type's other codes. */
  unknownCodes?: UnknownCode[];
  /** Card #993 P3c: texts remembered as Don't import (normalized), and the cells in the range they
   *  left unread (older servers omit both). */
  skipTexts?: { codes: string[]; names: string[] };
  notImported?: number;
  codeAliases?: Record<string, string[]>;
  /** Card #628: names in dedicated or list cells that are no one's (older servers omit it). */
  unknownNames?: UnknownCode[];
  /** Card #640: picked names the server still asks about (older servers omit it). */
  pickedNames?: string[];
  countDiffs: { countId: string; date: string; file: number; yosched: number }[];
  exports?: { id: string; exportedAt: string; rangeStart: string; rangeEnd: string; layout: string; fileName: string; cells: number }[];
  live: { staffId: string; date: string; shiftTypeId: string; isLocked: boolean }[];
};
type Start = { range: { start: string; end: string } | null; files: { id: string; name: string }[]; today: string; outputFormat?: "yosched" | "original"; fileNamePattern?: string };
type Person = { id: string; initials: string };
type ShiftLite = { id: string; code: string; dedicatedColumn?: boolean };

/** Card #1018 L1: the approved mockup's look (template.html), exact hexes: Tailwind v4's names differ. */
const SEL = "bg-[#1e293b] border border-[#475569] rounded-md px-2 py-1 text-[13px] text-[#e2e8f0] disabled:opacity-50";
const LBL = "text-[12px] text-[#94a3b8] mb-1.5";
const DROP = "flex items-center gap-[14px] rounded-[10px] border-2 border-dashed p-4";
/** The file box's icon: green when it holds a file, faint when not. */
function FileIcon({ text, empty }: { text: string; empty?: boolean }) {
  return <div aria-hidden className={`flex h-[46px] w-[38px] shrink-0 items-end justify-center rounded-[5px] pb-[5px] text-[11px] font-bold ${empty ? "bg-[#334155] text-[#64748b]" : "bg-[#14532d] text-[#bbf7d0]"}`}>{text}</div>;
}
/** Card #1018 L2: one question of the M1b step (mockup .q): text left, the menu right. */
const Q = "mt-2 flex flex-wrap items-center gap-x-[10px] gap-y-1 rounded-lg border border-[#334155] bg-[#0f172a] px-3 py-[10px] text-[13px] text-[#e2e8f0]";
/** Card #1018 L2: a question's menu drawn as the mockup's .sel ("CALL ▾"); the real select lies over it,
 *  unseen, so the keyboard, screen readers and the browser's own list stay native. The drawn text is
 *  aria-hidden: the select itself is what is read out. */
function PairSelect({ value, none, options, onChange }: { value: string; none: string; options: readonly { value: string; label: string }[]; onChange: (v: string) => void }) {
  const text = pairSelectText(options, value, none);
  return (
    <span className="relative ml-auto inline-flex min-w-[150px] items-center rounded-md border border-[#475569] bg-[#1e293b] px-2 py-1 text-[#e2e8f0] focus-within:ring-2 focus-within:ring-blue-500">
      <span aria-hidden="true" className={text === null ? "text-[#94a3b8]" : undefined}>{text ?? "Choose"} ▾</span>
      <select data-pair-select className="absolute inset-0 h-full w-full cursor-pointer opacity-0" value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </span>
  );
}
/** Card #1018 L2: what the mockup leaves off the row (how many cells, which sheets), on hover instead. */
function cellsTitle(cells: number | null, sheets: readonly string[]): string {
  const parts: string[] = [];
  if (cells !== null) parts.push(`${cells} ${cells === 1 ? "cell" : "cells"}`);
  if (sheets.length > 0) parts.push(sheets.join(", "));
  return parts.join(" · ");
}
const BTN = "px-3 py-1.5 text-xs rounded disabled:opacity-40";
/** Card #993 P3b: what the file asks, from the dialog's kept copy of the last review. */
function reconcileQ(k: Pick<Review, "unknownCodes" | "unknownNames" | "unmatched" | "headers"> & { dupAt?: Record<string, string> }): ReconcileInput {
  return { unknownCodes: k.unknownCodes ?? [], unknownNames: k.unknownNames ?? [], unmatched: k.unmatched, dateSheets: k.headers.filter((h) => h.dateCols.length > 1), dupAt: k.dupAt };
}

export function MergeFileDialog({ onClose, onStaged, onPreview, onMergeForm, onUndone, staff, shiftTypes }: {
  onClose: () => void;
  /** Card #842: what the merged file will change, and how to ask again (the same file and choices);
   *  null when it no longer holds (a new file or choice, an Undo), so the schedule drops it too, and the
   *  page's download (P5-2). Card #993 P5-3: the dialog's count is its own; only the drop is sent. */
  onPreview?: (p: { preview: ExportPreview; rebuild: () => FormData } | null) => void;
  /** Card #993 P5-2 (review #7168 W3): after a Show, the download's own form for the shown file
   *  (exportForm, naming the file the Show made, if it made one), so the page can download the
   *  merged file after the dialog closes. The page owns that download. */
  onMergeForm?: (p: { rebuild: () => FormData; fileLabel: string }) => void;
  /** An Undo from the history is done (it may finish after this dialog closed): the page's own handler,
   *  which knows about Live (review #7182). Without one, the page reloads. */
  onUndone?: () => void;
  /** Card #648: the file's differences were stored as changes shown on the schedule. */
  /** Card #993 P3a: `first`, the change to go to (null for a stale reply or an older server). */
  /** Card #993 P3b (review #7102): `notRemembered`, the pairings this merge could not remember, sent
   *  when the dialog closes so the schedule still shows it. */
  /** Card #993 P3c (review #7115 W4): `notImported`, the cells Don't import left unread (0 or absent
   *  from an older server), so the schedule says so even when nothing else was stored. */
  /** Card #993 P5-3 (review #7168 W4): `agreementUnrecorded`, a server before P5-1 recorded no agreement. */
  onStaged?: (r: { pending: number; notes: number; rejectedEarlier: number; first: { date: string; staffId: string } | null; notRemembered?: string; notImported?: number; agreementUnrecorded?: boolean; keptYosched?: number }) => void;
  staff: readonly Person[];
  shiftTypes: readonly ShiftLite[];
}) {
  const [start, setStart] = useState<Start | null>(null);
  const [file, setFile] = useState<File | null>(null);
  // Card #993 P1: "Months to compare". Each mode keeps its own choice; the range sent is derived
  // from the mode shown. `touched`: the user chose since this file was selected (a file-months
  // reply then never overrides it); `chosen`: months were ever chosen, by the user or the file (a
  // late /start default then never overrides them).
  const [mode, setMode] = useState<"months" | "year" | "dates">("dates");
  const [span, setSpan] = useState<Span>(null);
  const [year, setYear] = useState(0);
  const [dates, setDates] = useState({ start: "", end: "" });
  const [fileMonthList, setFileMonthList] = useState<Ym[]>([]);
  const [fmNote, setFmNote] = useState<string | null>(null);
  // Card #1018 L1: what the Import file box's gray line says (from the same file-months reply, bound by fmSeq).
  const [fileMeta, setFileMeta] = useState<{ sheets?: unknown; dates?: { start: string; end: string } | null; people?: unknown } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const touched = useRef(false);
  const chosen = useRef(false);
  const fmSeq = useRef(0);
  const fmAbort = useRef<AbortController | null>(null);
  const range = mode === "months" ? spanRange(span) ?? { start: "", end: "" } : mode === "year" ? yearRange(year) : dates;
  const long = range.start !== "" && range.end !== "" && range.end >= range.start && tooLong(range);
  // Card #993 P2: which file in YoSched this upload is. `ident`: what the file-months reply said
  // (or "fallback": an older server, or no usable reply; the browser then reads the name itself
  // once /start is in). `choice`: chosen under Change, or the file a Show / Apply just made; it
  // wins over `ident`, so a late reply never overrides it. Both are reset with the file.
  const [ident, setIdent] = useState<IdentReply>(null);
  const [choice, setChoice] = useState<FileChoice | null>(null);
  // Review #7049: files a Show / Apply made here. They exist in YoSched, so they stay listed under
  // Change (whatever is chosen, for any upload) though /start was read before they were made.
  const [made, setMade] = useState<readonly { id: string; name: string }[]>([]);
  const [changing, setChanging] = useState(false);
  const { autoName, auto, fileChoices, fileId, newName, ready: idReady } = resolveIdentity({ uploadName: file?.name ?? null, ident, choice, start, made });
  const [columns, setColumns] = useState<Record<string, unknown>>({});
  const [dateCols, setDateCols] = useState<Record<string, number>>({});
  const [review, setReview] = useState<Review | null>(null);
  // Card #629 (review #3703): the column picker outlives a cleared review, so choosing a column
  // never hides the picker or its "Remember" boxes. It is reset with the file.
  const [kept, setKept] = useState<Pick<Review, "unmatched" | "columnChoices" | "staffAliases" | "mayRemember" | "headers" | "unknownCodes" | "codeAliases" | "unknownNames" | "skipTexts"> & { hiddenNames?: UnknownCode[]; dupAt?: Record<string, string> } | null>(null);
  // Card #629 slice 2: this upload's reading of codes YoSched could not read (normalized text →
  // shift type id), and which of them to remember in Settings. Reset with the file.
  const [codes, setCodes] = useState<Record<string, string>>({});
  // Card #628: this upload's reading of names YoSched could not read (normalized text → staff id).
  const [names, setNames] = useState<Record<string, string>>({});
  // Card #993 P3b: every pairing is remembered (no checkbox); what could not be is said here, and
  // kept in a ref for the schedule's bar when Show closes the dialog (review #7102).
  const [rememberNote, setRememberNote] = useState<string | null>(null);
  const notRememberedRef = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Card #648: one key for "Show on the schedule" too: a retry after a lost reply returns the same
  // stored changes, never a second upload. Card #993 P3a (review #7064): one key per input, not per
  // compare (Show compares first): reset by a change of input or a received reply only.
  const stageKeys = useRef(makeStageKeys(() => crypto.randomUUID()));
  // Card #993 P5-3: a panel under More ▾, read from the review: File details, or Downloads not marked as saved.
  const [panel, setPanel] = useState<"details" | "exports" | null>(null);
  /** Card #1018 L1: the More ▾ menu is open (the dialog's Escape then closes only the menu). */
  const [moreOpen, setMoreOpen] = useState(false);
  const schedHref = useSchedHref();
  const { zone } = useTimeZone();
  /** Card #993 P3c-2: the Pairings list, stacked above this dialog (which ignores Escape while it is open). */
  const [pairingsOpen, setPairingsOpen] = useState(false);
  const [pairingsCount, setPairingsCount] = useState<number | null>(null);
  /** Card #1018 L1: the menu's count and the Pairings window's count share one sequence; the newest read wins. */
  const pcSeq = useRef(0);
  const pairingsLoaded = (n: number) => { pcSeq.current++; setPairingsCount(n); };
  // Bumped on every change of what a stage was made from (review #3829): a late reply then never
  // puts its file identity into the new choice.
  const stageSeq = useRef(0);
  const [staging, setStaging] = useState(false);
  const [stageNote, setStageNote] = useState<string | null>(null);
  // A Mark as saved or an Undo on its way (Undo reports through the history's onBusy).
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // Card #993 P5-3: the history window shared with the FM bar (merge-history.tsx), from More ▾.
  const [historyOpen, setHistoryOpen] = useState(false);
  // Card #611 slice 6b-1: the merged file. Its own sequence and abort, so a late reply from an
  // older request never starts a download; its links are freed on replacement and on close.
  const [downloading, setDownloading] = useState(false);
  const [download, setDownload] = useState<ExportOutcome | null>(null);
  const dlSeq = useRef(0);
  const dlAbort = useRef<AbortController | null>(null);
  // Card #842: what "Download the merged file" will change, for the file and choices as they were asked.
  const [preview, setPreview] = useState<ExportPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const pvSeq = useRef(0);
  const pvAbort = useRef<AbortController | null>(null);
  const onPreviewRef = useRef(onPreview);
  useEffect(() => { onPreviewRef.current = onPreview; }, [onPreview]);
  /** Review #5771: the preview no longer holds. Drop it here, its pending request, and the copy the
   *  schedule marks from, never one of them only. */
  const dropPreview = useCallback(() => {
    pvSeq.current++;
    pvAbort.current?.abort();
    setPreviewing(false);
    setPreview(null);
    onPreviewRef.current?.(null);
  }, []);
  const dlOutcome = useRef<ExportOutcome | null>(null);
  useEffect(() => () => { dlAbort.current?.abort(); dlOutcome.current?.release(); }, []);
  const seq = useRef(0);
  const abort = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; abort.current?.abort(); fmAbort.current?.abort(); }, []);

  // Card #993 P5-3: nothing here changes the schedule (an Undo is the page's own onUndone).
  const close = () => { abort.current?.abort(); fmAbort.current?.abort(); onClose(); };
  useEscape(() => { if (!pairingsOpen && !historyOpen && !moreOpen) close(); });

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const r = await fetch("/api/schedule/merge/start");
        const b = await r.json().catch(() => null);
        if (!live || !mounted.current) return;
        if (!r.ok) { setError(b?.error ?? `The server answered ${r.status}.`); return; }
        setStart(b as Start);
        setYear(Number(String(b.today).slice(0, 4)));
        // Card #993 P1: the Settings default, unless months were chosen meanwhile (review #7008).
        if (b.range && !chosen.current) {
          setDates(b.range);
          const whole = wholeMonthsSpan(b.range);
          if (whole) { setSpan(whole); setMode("months"); }
        }
      } catch (e) {
        if (live && mounted.current) setError(e instanceof Error ? e.message : "Could not open the merge.");
      }
    })();
    return () => { live = false; };
  }, []);

  /** Any change to what the review was made from: drop a pending reply and the shown review. */
  const invalidate = useCallback(() => {
    seq.current++;
    stageSeq.current++;
    stageKeys.current.reset();
    abort.current?.abort();
    dlSeq.current++;
    dlAbort.current?.abort();
    setDownloading(false);
    dropPreview();
    setBusy(false);
    setReview(null);
    setPanel(null);
  }, [dropPreview]);

  /** Card #993 P3c-2 (review #7143 W1): the Pairings list changed these texts. This upload's own
   *  choices for them would beat the new pairing, and the review's copy of what is remembered is stale:
   *  forget exactly those (merge-reconcile forgetChangedPairings); Show compares again first. */
  const forgetPairings = (changed: readonly ChangedPairing[]) => {
    invalidate();
    const r = forgetChangedPairings({ codes, names, columns }, kept, changed);
    setCodes(r.codes);
    setNames(r.names);
    setColumns(r.columns);
    setKept(r.kept);
  };

  /** Card #993 P1: a month, mode, year or date choice. It drops a pending review first, as the
   *  date inputs always did, and is the user's own: a file's months never override it. */
  const choose = (f: () => void) => { invalidate(); touched.current = true; chosen.current = true; f(); };

  /** Card #993 P1: ask which months the chosen file holds; mark them, and pick them unless the
   *  user chose since the file was selected. The reply is bound to its file (review #7008). */
  async function readFileMonths(f: File | null) {
    const my = ++fmSeq.current;
    fmAbort.current?.abort();
    touched.current = false;
    setFileMonthList([]);
    setFmNote(null);
    setFileMeta(null);
    if (!f) return;
    const ac = new AbortController();
    fmAbort.current = ac;
    const form = new FormData();
    form.set("file", f, f.name);
    try {
      const r = await fetch("/api/schedule/merge/file-months", { method: "POST", body: form, signal: ac.signal });
      const b = await r.json().catch(() => null);
      if (my !== fmSeq.current || !mounted.current) return;
      setIdent({ value: (r.ok && parseIdentity(b?.identity)) || "fallback" });
      if (!r.ok) { setFmNote(`Could not tell which months the file holds: ${b?.error ?? `the server answered ${r.status}.`}`); return; }
      const months = parseYmList(b?.months);
      setFileMonthList(months);
      const dates = b?.dates && typeof b.dates.start === "string" && typeof b.dates.end === "string" ? { start: b.dates.start, end: b.dates.end } : null;
      setFileMeta({ sheets: b?.sheets, dates, people: b?.people });
      if (touched.current || months.length === 0) return;
      invalidate();
      chosen.current = true;
      setSpan(spanOf(months));
      setMode("months");
    } catch (e) {
      if (my === fmSeq.current && mounted.current && !(e instanceof DOMException && e.name === "AbortError")) {
        setIdent({ value: "fallback" });
        setFmNote(`Could not tell which months the file holds: ${e instanceof Error ? e.message : "the request failed."}`);
      }
    }
  }

  /** The review it read, or null when it was stale, refused or lost (card #993 P3a: Show acts on its own reply). */
  async function post(): Promise<Review | null> {
    if (!file || !range.start || !range.end) return null;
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
    if (Object.keys(codes).length) form.set("codes", JSON.stringify(codes));
    if (Object.keys(names).length) form.set("names", JSON.stringify(names));
    setBusy(true);
    setError(null);
    try {
      // Card #993 P3b: every pairing chosen above is remembered first, one call each (no checkbox),
      // except what cannot be (merge-reconcile). A refused one still applies to this merge.
      const toRemember = kept ? pairingsToRemember(reconcileQ(kept), { codes, names, columns, dateCols }, {
        mayRemember: !!kept.mayRemember, headers: kept.headers, codeAliases: kept.codeAliases, staffAliases: kept.staffAliases, skipTexts: kept.skipTexts,
      }) : [];
      const refused: string[] = [];
      for (const p of toRemember) {
        const s = await fetch("/api/settings/file-merge/pairing", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(p), signal: ac.signal });
        if (!s.ok) {
          // An older server has no pairing route (404): the pairing still applies to this merge.
          const why = s.status === 404 ? "this YoSched cannot remember pairings yet" : (await s.json().catch(() => null))?.error ?? `the server answered ${s.status}`;
          refused.push(`"${p.text}" as ${p.kind === "code" ? code(p.to) : initials(p.to)}: ${why}`);
        }
      }
      if (my !== seq.current || !mounted.current) return null;
      if (toRemember.length > 0) {
        const note = refused.length ? `Not remembered: ${refused.join("; ")}` : null;
        notRememberedRef.current = note; // showNow's stage runs in this closure: its state would be stale
        setRememberNote(note);
      }
      const r = await fetch("/api/schedule/merge/review", { method: "POST", body: form, signal: ac.signal });
      const b = await r.json().catch(() => null);
      if (my !== seq.current || !mounted.current) return null; // a later change made this reply stale
      if (!r.ok) { setError(b?.error ?? `The server answered ${r.status}.`); return null; }
      const rv = b as Review;
      setReview(rv);
      // A code read through this upload's choice is no longer unknown; keep it listed so the choice
      // can still be changed.
      const stillChosen = (kept?.unknownCodes ?? []).filter((u) => codes[u.normalized] && !(rv.unknownCodes ?? []).some((x) => x.normalized === u.normalized));
      const unknownCodes = [...(rv.unknownCodes ?? []), ...stillChosen].sort((p, q) => p.normalized.localeCompare(q.normalized));
      // Card #640/#641: a picked name stays listed while the server still asks about it; otherwise
      // it is set aside (the pick still applies) and comes back when the server asks again.
      const shownNames = keepPickedNames({ shown: kept?.unknownNames ?? [], hidden: kept?.hiddenNames ?? [] }, names, rv);
      // Card #993 P3b: a chosen column is matched (no longer unmatched); keep its row so the choice can change.
      const stillChosenCols = (kept?.unmatched ?? []).filter((u) => columns[u.header] !== undefined && !rv.unmatched.some((x) => x.header === u.header));
      const unmatched = [...rv.unmatched, ...stillChosenCols];
      // Card #1011 (review #7115 W2): the server's "two columns on one target" verdict, keyed on the
      // column choices this compare was sent: it holds until one of them changes.
      setKept({ unmatched, columnChoices: rv.columnChoices, staffAliases: rv.staffAliases, mayRemember: rv.mayRemember, headers: rv.headers, unknownCodes, codeAliases: rv.codeAliases, unknownNames: shownNames.shown, hiddenNames: shownNames.hidden, skipTexts: rv.skipTexts, dupAt: duplicateVerdicts(rv.unmatched, unmatched, columns) });
      setNotice(null);
      setStageNote(null);
      return rv;
    } catch (e) {
      if (my === seq.current && mounted.current && !(e instanceof DOMException && e.name === "AbortError")) {
        setError(e instanceof Error ? e.message : "The review failed.");
      }
    } finally {
      if (my === seq.current && mounted.current) setBusy(false);
    }
    return null;
  }

  const initials = useCallback((id: string) => staff.find((s) => s.id === id)?.initials ?? "?", [staff]);
  const code = useCallback((id: string | null) => (id ? shiftTypes.find((s) => s.id === id)?.code ?? "?" : "—"), [shiftTypes]);

  /** A file identity: agreed values are remembered only for a named file (card #993 P2: always,
   *  once a file is chosen and known). */
  const named = fileId !== "" || newName !== "";

  /** Card #648: store the file's differences as changes shown on the schedule (FM); nothing on
   *  the schedule changes. The server compares the file again. Card #993 P3a: `rv` is the review it
   *  was asked for; P5-3: success always closes the dialog (the second screen's "stay" form is gone). */
  async function stage(rv: Review) {
    if (!file || staging || saving || !named) return;
    const my = ++stageSeq.current;
    const form = new FormData();
    form.set("file", file, file.name);
    form.set("rangeStart", range.start);
    form.set("rangeEnd", range.end);
    form.set("fileId", fileId);
    if (Object.keys(columns).length) form.set("columns", JSON.stringify(columns));
    if (Object.keys(dateCols).length) form.set("dateCols", JSON.stringify(dateCols));
    if (Object.keys(codes).length) form.set("codes", JSON.stringify(codes));
    if (Object.keys(names).length) form.set("names", JSON.stringify(names));
    form.set("stageKey", stageKeys.current.take());
    if (rv.importKey !== undefined) form.set("importKey", rv.importKey);
    // The name this request sends: a file it makes is listed under it, whatever the box says later.
    const sentName = newName;
    if (fileId === "" && sentName) form.set("newFileName", sentName);
    setStaging(true);
    setError(null);
    setStageNote(null);
    try {
      const r = await fetch("/api/schedule/merge/stage", { method: "POST", body: form });
      const b = await r.json().catch(() => null);
      if (!mounted.current) return;
      // Review #7064: acted on (jump, close, the key) only while no input changed since it was sent.
      const current = my === stageSeq.current;
      const o = afterStage(r.ok ? { kind: "ok", body: b } : { kind: "refused", status: r.status }, current, "close");
      const n = Number(b?.pending ?? 0), notes = Number(b?.notes ?? 0), earlier = Number(b?.rejectedEarlier ?? 0), notImported = Number(b?.notImported ?? 0) || 0, keptYosched = Number(b?.keptYosched ?? 0) || 0;
      // The changes are stored whatever happened since: the schedule reads them again.
      if (o.refresh) onStaged?.({ pending: n, notes, rejectedEarlier: earlier, first: o.first, ...(o.close && notRememberedRef.current ? { notRemembered: notRememberedRef.current } : {}), ...(o.close && notImported > 0 ? { notImported } : {}), ...(o.close && keptYosched > 0 ? { keptYosched } : {}), ...(o.close && r.ok && !agreedRecorded(b) ? { agreementUnrecorded: true } : {}) });
      if (o.spendKey) stageKeys.current.reset();
      if (!current) return; // the file, its name or the review changed meanwhile
      if (!r.ok) {
        setError(b?.error ?? `The server answered ${r.status}.`);
        if (o.invalidate) invalidate(); // something changed: compare again
        return;
      }
      // A file named just now: keep its id (the dialog may be opened again on it).
      if (b?.fileId && !fileId) {
        const id = b.fileId as string;
        // The name the server keeps: a retry may replay a file made under an earlier name.
        const name = typeof b.fileLabel === "string" ? b.fileLabel : sentName;
        setChoice({ fileId: id, name, by: "made" });
        setMade((m) => (m.some((f) => f.id === id) ? m : [...m, { id, name }]));
      }
      // Card #993 P5-2: the page's download of the shown file (the id of a file made just now).
      if (onMergeForm) {
        const form = exportForm();
        if (b?.fileId && !fileId) form.set("fileId", String(b.fileId));
        const fileLabel = typeof b?.fileLabel === "string" ? b.fileLabel : file.name;
        onMergeForm({ rebuild: () => { const f = new FormData(); form.forEach((v, k) => f.append(k, v)); return f; }, fileLabel });
      }
      // The dialog's own close (review #7064).
      if (o.close) close();
    } catch {
      // The reply was lost: the key is kept, so showing again returns the same stored changes.
      if (mounted.current && my === stageSeq.current) setStageNote("YoSched could not tell whether the changes were stored. Show on the schedule again is safe: it never stores them twice.");
    } finally {
      if (mounted.current) setStaging(false);
    }
  }

  /** Card #993 P3a: compare, then show the changes on the schedule and close, unless the file asks
   *  something first. P3b: every row above needs a choice first ("Don't import" is one). */
  async function showNow() {
    if (!file || !idReady || !named || busy || staging || saving || long || left > 0) return;
    // A name typed while the file is read moves stageSeq, not seq: this click's stage would still
    // send the old name (review #7074), so it stops and Show is clicked again.
    const stageAt = stageSeq.current;
    const rv = await post();
    if (!rv || !mounted.current || stageAt !== stageSeq.current) return;
    if (!mayStage(needsAnswer(rv, { codes, names, dateCols }), false)) return; // the dialog stays with the questions
    await stage(rv);
  }


  /** The download's own form (card #842: the preview sends the very same one). */
  function exportForm(): FormData {
    const form = new FormData();
    if (!file) return form;
    form.set("file", file, file.name);
    form.set("rangeStart", range.start);
    form.set("rangeEnd", range.end);
    form.set("fileId", fileId);
    // The review's own column and date-column choices: the file is written into the reviewed cells.
    if (Object.keys(columns).length) form.set("columns", JSON.stringify(columns));
    if (Object.keys(dateCols).length) form.set("dateCols", JSON.stringify(dateCols));
    if (Object.keys(codes).length) form.set("codes", JSON.stringify(codes));
    if (Object.keys(names).length) form.set("names", JSON.stringify(names));
    return form;
  }

  /** Card #993 P5-3: the merged file's count for More ▾. It stays in the dialog: opening a menu never
   *  marks the schedule (the page reads its own count after a Show, P5-2). */
  async function previewMerged() {
    if (!file || !range.start || !range.end) return;
    const my = ++pvSeq.current;
    pvAbort.current?.abort();
    const ac = new AbortController();
    pvAbort.current = ac;
    const form = exportForm();
    setPreviewing(true);
    setError(null);
    try {
      const r = await fetch("/api/schedule/merge/export/preview", { method: "POST", body: form, signal: ac.signal });
      const b = await r.json().catch(() => null);
      if (my !== pvSeq.current || !mounted.current) return;
      if (!r.ok || !b?.preview) { setPreview(null); setError(b?.error ?? `The server answered ${r.status}.`); return; }
      setPreview(b.preview as ExportPreview);
    } catch (e) {
      if (my === pvSeq.current && mounted.current && !(e instanceof DOMException && e.name === "AbortError")) setError(e instanceof Error ? e.message : "YoSched could not tell what the file will change.");
    } finally {
      if (my === pvSeq.current && mounted.current) setPreviewing(false);
    }
  }

  async function downloadMerged() {
    // Review #7192: not while the file identity loads (a known file would download untracked).
    if (!file || !idReady || !range.start || !range.end) return;
    const my = ++dlSeq.current;
    dlAbort.current?.abort();
    const ac = new AbortController();
    dlAbort.current = ac;
    const form = exportForm();
    setDownloading(true);
    setError(null);
    try {
      const r = await fetch("/api/schedule/merge/export", { method: "POST", body: form, signal: ac.signal });
      if (my !== dlSeq.current || !mounted.current) return;
      if (!r.ok) { const b = await r.json().catch(() => null); setError(b?.error ?? `The server answered ${r.status}.`); return; }
      const cd = r.headers.get("content-disposition") ?? "";
      const star = /filename\*=UTF-8''([^;]+)/i.exec(cd)?.[1];
      const name = star ? decodeURIComponent(star) : /filename="([^"]+)"/i.exec(cd)?.[1] ?? "merged schedule";
      const bytes = new Uint8Array(await r.arrayBuffer());
      const next = startDownloads([{ name, mime: r.headers.get("content-type") ?? "application/octet-stream", bytes }], browserExportEnv(), () => my !== dlSeq.current || !mounted.current);
      if (next.kind !== "downloads") return;
      dlOutcome.current?.release();
      dlOutcome.current = next;
      setDownload(next);
      // A download of a named file is recorded: list it for "Mark as saved" now (review #3659).
      const exportId = r.headers.get("x-merge-export-id");
      if (exportId) {
        const entry = { id: exportId, exportedAt: new Date().toISOString(), rangeStart: range.start, rangeEnd: range.end, layout: r.headers.get("x-merge-export-layout") ?? "yosched", fileName: name, cells: Number(r.headers.get("x-merge-export-cells") ?? 0) };
        setReview((rv) => (rv ? { ...rv, exports: [entry, ...(rv.exports ?? []).filter((x) => x.id !== exportId)] } : rv));
      }
    } catch (e) {
      if (my === dlSeq.current && mounted.current && !(e instanceof DOMException && e.name === "AbortError")) setError(e instanceof Error ? e.message : "The merged file could not be made.");
    } finally {
      if (my === dlSeq.current && mounted.current) setDownloading(false);
    }
  }

  async function confirmSaved(e: NonNullable<Review["exports"]>[number]) {
    if (!window.confirm(`Mark the merged file downloaded ${new Date(e.exportedAt).toLocaleString(undefined, { hour12: false })} (${e.rangeStart} to ${e.rangeEnd}) as saved in place of the file you merge with? Its ${e.cells} changed cells become the agreed values. Only do this if THIS file is now the one everyone uses.`)) return;
    setSaving(true);
    setError(null);
    try {
      const r = await fetch(`/api/schedule/merge/exports/${encodeURIComponent(e.id)}/confirm`, { method: "POST" });
      const b = await r.json().catch(() => null);
      if (!mounted.current) return;
      if (!r.ok) { setError(b?.error ?? `The server answered ${r.status}.`); return; }
      const skipped = (b.skipped?.length ?? 0) as number;
      setNotice(`Marked as saved: ${b.agreed} agreed value${b.agreed === 1 ? "" : "s"} recorded${skipped ? `; ${skipped} left as they were (changed or agreed again since the download)` : ""}. This can be undone under More ▾ › Merge history and Undo.`);
      // What was read before is out of date: the panel closes, and More ▾ reads again when opened.
      invalidate();
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : "Could not mark the file as saved.");
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  async function saveLayout() {
    // Review #3715: choosing a column clears the review; the picker's own copy has the headers.
    const src = review ?? kept;
    if (!src) return;
    const name = window.prompt("A name for this column layout:")?.trim();
    if (!name) return;
    const head = src.headers.find((h) => h.headerRow >= 0);
    const r = await fetch("/api/settings/file-merge/layouts", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, headers: head?.headers ?? [], columns, dateCol: null, csvDelimiter: null, csvEncoding: null }),
    });
    const b = await r.json().catch(() => null);
    if (mounted.current) setNotice(r.ok ? `Saved the layout "${name}".` : (b?.error ?? `The server answered ${r.status}.`));
  }
  /** A new upload, from the file input or a drop on the Import file box (card #1018 L1): everything
   *  read for the last one is dropped, then the new one is read. */
  function pickFile(f: File | null) {
    invalidate(); setColumns({}); setDateCols({}); setKept(null); setCodes({}); setNames({}); setRememberNote(null); notRememberedRef.current = null; setIdent(null); setChoice(null); setChanging(false); setFile(f); void readFileMonths(f);
  }
  const need = review ? needsAnswer(review, { codes, names, dateCols }) : null;
  // Card #993 P3b: one row per question; Show waits for a choice on each ("Don't import" is one).
  const rstate = { codes, names, columns, dateCols };
  const askRows = kept ? reconcileRows(reconcileQ(kept), rstate) : [];
  const left = rowsLeft(askRows);
  /** Card #1018 L2: mockup M1b is "one short step": while the file asks something, only the questions
   *  and the bottom row are drawn. The same askRows gate Show, so the two cannot disagree. */
  const asking = !!kept && askRows.length > 0;
  const reconcileRef = useRef<HTMLDivElement | null>(null);
  const wasAsking = useRef(false);
  // Card #1018 L2: focus the first unanswered question when the step appears (review #7260); the
  // focused Show was in the part that stays, so nothing else would move it. A review the open More ▾
  // started may reveal the questions: the menu keeps focus then (review #7262 W1).
  useEffect(() => {
    if (asking && !wasAsking.current && !moreOpen) {
      const box = reconcileRef.current;
      const el = box?.querySelector<HTMLSelectElement>('[data-answered="false"] select') ?? box?.querySelector<HTMLSelectElement>("select");
      el?.focus();
    }
    wasAsking.current = asking;
  }, [asking, moreOpen]);
  const showOff = !file || !idReady || !named || !range.start || !range.end || busy || staging || saving || long || left > 0;
  // Card #624: nothing compared yet (a date column to choose): no Download.
  const notCompared = review?.compared === false;
  /** Card #993 P5-3: opening More ▾ reads what its items need: the review (details, downloads not
   *  marked as saved, whether anything was compared) and the merged file's count. */
  const openMore = () => {
    const need = moreMenuReads({ file: !!file, idReady, rangeStart: range.start, rangeEnd: range.end, long, review: review !== null, busy, preview: preview !== null, previewing });
    if (need.review) void post();
    if (need.preview) void previewMerged();
    void readPairingsCount();
  };
  /** Card #1018 L1: "Pairings… · N" from the first open (the mockup's count), not only after Pairings was opened. */
  const readPairingsCount = async () => {
    const my = ++pcSeq.current;
    try {
      const r = await fetch("/api/settings/file-merge/pairing");
      const b = await r.json().catch(() => null);
      if (my !== pcSeq.current || !mounted.current) return;
      const n = pairingsCountOf(r.ok, b);
      if (n !== null) setPairingsCount(n);
    } catch {
      // The count is only a hint: the item still opens Pairings, which shows its own load error.
    }
  };
  /** Card #1018 L1: More ▾ in the mockup's order; items the mockup does not draw only when they apply. */
  const exportsLeft = review?.exports?.length ?? 0;
  const moreItems: MoreItem[] = [
    { key: "pairings", data: "data-merge-pairings", label: <>Pairings…{pairingsCount !== null && <small className="text-[#64748b]"> · {pairingsCount}</small>}</>, onSelect: () => setPairingsOpen(true) },
    { key: "download", data: "data-merge-download", disabled: !file || !idReady || !range.start || !range.end || long || notCompared || downloading || saving,
      title: notCompared ? "Nothing was compared yet: choose the date column, or other months." : undefined,
      label: downloading ? "Making the file…" : preview ? `Download the merged file (${changesWord(preview.total)})` : "Download the merged file", onSelect: () => void downloadMerged() },
    { key: "history", data: "data-merge-history-open", label: "Merge history and Undo", onSelect: () => setHistoryOpen(true) },
    // The link leaves the schedule: the dialog closes first, so none is left over the Settings page.
    { key: "layouts", data: "data-merge-layouts", label: "Saved layouts", href: schedHref("/settings#file-merge"), title: "Settings › File Merge: the saved column layouts", onSelect: close },
    ...(exportsLeft > 0 ? [{ key: "exports", data: "data-merge-exports-open" as const, extra: true, label: `Downloads not marked as saved (${exportsLeft})`, onSelect: () => setPanel("exports") }] : []),
    ...(review ? [{ key: "details", data: "data-merge-details-open" as const, extra: true, label: "File details", onSelect: () => setPanel("details") }] : []),
    // Card #993 P3c-2: moved here from under the reconcile list (P3b plan note).
    ...(askRows.some((r) => r.kind === "column") ? [{ key: "layout", data: "data-merge-save-layout" as const, extra: true, disabled: busy || Object.keys(columns).length === 0, label: "Save these columns as a layout", onSelect: () => void saveLayout() }] : []),
  ];
  const box = file ? exportBox({ auto, choice, files: fileChoices, autoName }, zone) : null;

  return (
    <div data-print-hide className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={close}>
      {/* Card #1018 L1: the approved mockup M1 (template.html .dlg): 560px, exact hexes. */}
      <div className="w-[560px] max-w-[95vw] max-h-[90vh] overflow-y-auto rounded-xl border border-[#334155] bg-[#111827] px-[22px] py-5 shadow-[0_20px_50px_rgba(0,0,0,.5)] text-[#e2e8f0]" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Merge with file">
        <div className="flex items-center justify-between">
          <h2 className="text-[18px] font-semibold text-[#e2e8f0]">Merge with file</h2>
          <button type="button" className="rounded-md bg-[#334155] px-2.5 py-1 text-[12px] font-medium text-[#cbd5e1] hover:bg-[#475569]" onClick={close}>Close</button>
        </div>

        {!asking && (<>
        {/* Card #1018 L1: Import file (mockup .drop). The box is the file input's label, so a click or the
            keyboard (the input stays focusable, sr-only) opens the browser's picker; a drop runs the same pickFile. */}
        <div className="mt-[14px]" data-merge-import>
          <div className={LBL}>Import file</div>
          <label data-merge-drop className={`${DROP} cursor-pointer focus-within:ring-2 focus-within:ring-blue-500 ${dragOver ? "border-[#93c5fd] bg-[#0f172a]" : "border-[#334155]"}`}
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }} onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault(); setDragOver(false);
              const f = e.dataTransfer.files?.[0];
              if (!f) return;
              if (!/\.(xlsx|csv)$/i.test(f.name)) { setError("Drop an Excel (.xlsx) or CSV file."); return; }
              setError(null); pickFile(f);
            }}>
            <FileIcon text={file ? fileBadge(file.name) : "XLSX"} empty={!file} />
            <div className="min-w-0">
              <div className="truncate font-semibold" title={file?.name}>{file ? file.name : "No file selected"}</div>
              <div className="text-[12px] text-[#94a3b8]">{file ? importMeta(fileMeta ?? {}) : "Excel (.xlsx) or CSV"}</div>
            </div>
            <span className="ml-auto shrink-0 text-[12px] text-[#93c5fd]">Drag or select</span>
            <input type="file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="sr-only"
              onChange={(e) => pickFile(e.target.files?.[0] ?? null)} />
          </label>
        </div>

        {/* Card #993 P1: Months to compare (mockup M1): Months | Whole year | Dates (#1018: the .seg switch,
            each part still a real radio). */}
        <fieldset className="mt-4 text-[13px] text-[#cbd5e1]">
          <legend className={LBL}>Months to compare</legend>
          <div className="mb-2 inline-flex overflow-hidden rounded-lg border border-[#334155] text-[12px]">
            {(["months", "year", "dates"] as const).map((m) => (
              <label key={m} className={`cursor-pointer border-r border-[#334155] px-[11px] py-[5px] last:border-r-0 focus-within:ring-2 focus-within:ring-inset focus-within:ring-blue-500 ${mode === m ? "bg-[#334155] text-white" : "text-[#94a3b8] hover:text-[#e2e8f0]"}`}>
                <input type="radio" name="merge-months-mode" value={m} checked={mode === m} className="sr-only" onChange={() => choose(() => setMode(m))} />
                {m === "months" ? "Months" : m === "year" ? "Whole year" : "Dates"}
              </label>
            ))}
          </div>
          {mode === "months" && start && (() => {
            const chips = chipMonths(start.today, fileMonthList, span);
            return (
              <div className="flex flex-wrap gap-1.5">
                {chips.map((m, i) => {
                  const on = inSpan(span, m);
                  const inFile = fileMonthList.some((x) => sameYm(x, m));
                  const dim = chipDim(i, chips.length, on, inFile);
                  return (
                    <button key={ymKey(m)} type="button" aria-pressed={on} onClick={() => choose(() => setSpan(clickChip(span, m)))}
                      className={`rounded-full border px-3 py-[5px] text-[13px] ${on ? "bg-[#1d4ed8] border-[#3b82f6] text-white font-semibold" : dim ? "border-dashed border-[#334155] bg-[#1e293b] text-[#64748b] hover:text-[#cbd5e1]" : "bg-[#1e293b] border-[#334155] text-[#cbd5e1] hover:bg-[#334155]"}`}>
                      {monthLabel(m)}{inFile && <small className={`text-[11px] font-normal ${on ? "text-[#bfdbfe]" : "text-[#94a3b8]"}`}> · in file</small>}
                    </button>
                  );
                })}
              </div>
            );
          })()}
          {mode === "year" && start && (
            <select aria-label="Year" className={SEL} value={year} onChange={(e) => choose(() => setYear(Number(e.target.value)))}>
              {yearChoices(start.today, fileMonthList, year).map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
          )}
          {mode === "dates" && (
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1 text-[12px] text-[#94a3b8]">From
                <input type="date" className={SEL} value={dates.start} onChange={(e) => choose(() => setDates({ ...dates, start: e.target.value }))} />
              </label>
              <label className="flex flex-col gap-1 text-[12px] text-[#94a3b8]">To
                <input type="date" className={SEL} value={dates.end} onChange={(e) => choose(() => setDates({ ...dates, end: e.target.value }))} />
              </label>
            </div>
          )}
          {long && <p className="mt-1 text-xs text-red-400">Merge at most {MAX_RANGE_DAYS} days at a time.</p>}
          {fmNote && <p className="mt-1 text-xs text-[#94a3b8]">{fmNote}</p>}
        </fieldset>

        {/* Card #993 P2 / #1018 L1: Export file, the YoSched file this upload is (mockup notes g-i); Change
            only when YoSched got it wrong. */}
        {file && box && (
          <div className="mt-4 text-[13px]" data-merge-identity>
            <div className={LBL}>Export file</div>
            <div className={`${DROP} border-[#334155]`}>
              <FileIcon text={fileBadge(/\.(csv|xlsx)$/i.test(box.name) ? box.name : file.name)} empty={!box.name} />
              <div className="min-w-0">
                <div className="truncate text-[15px] font-semibold" title={box.name}>{box.name || "…"}</div>
                <div className="text-[12px] text-[#94a3b8]">{box.meta}</div>
              </div>
              <button type="button" className="ml-auto shrink-0 rounded text-[12px] text-[#93c5fd] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500" aria-expanded={changing} onClick={() => setChanging((c) => !c)}>Change</button>
            </div>
            {changing && (
              <div className="mt-2 flex flex-wrap items-end gap-3 text-[12px] text-[#94a3b8]">
                <label className="flex flex-col gap-1">Which file is this?
                  <select className={SEL} value={fileId} onChange={(e) => { const v = e.target.value; invalidate(); setChoice({ fileId: v, name: v ? "" : autoName, by: "user" }); }}>
                    <option value="">A file not merged before</option>
                    {fileChoices.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                  </select>
                </label>
                {fileId === "" && (
                  <label className="flex flex-col gap-1">Name
                    <input type="text" className={SEL} maxLength={80} value={choice && choice.fileId === "" ? choice.name : newName} placeholder={autoName} onChange={(e) => { stageSeq.current++; stageKeys.current.reset(); setChoice({ fileId: "", name: e.target.value, by: "user" }); }} />
                  </label>
                )}
              </div>
            )}
          </div>
        )}
        </>)}

        {/* Notes, panels and the reconcile rows sit above the bottom row. */}
        <div className="mt-4 space-y-3 empty:hidden">
        {error && <p className="text-sm text-red-400">{error}</p>}
        {notice && <p className="text-sm text-amber-300">{notice}</p>}
        {stageNote && <p className="text-sm text-amber-300">{stageNote}</p>}
        {download && download.retry.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            If the download did not start:
            {download.retry.map((f) => <a key={f.url} href={f.url} download={f.name} className={buttonClass("secondary", "small")}>{f.name}</a>)}
          </div>
        )}

        {panel !== null && review && (
          <div data-merge-panel className="space-y-2 border-t border-slate-800 pt-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-200">{panel === "details" ? "File details" : "Downloads not marked as saved"}</h3>
              <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} onClick={() => setPanel(null)}>Hide</button>
            </div>
            {panel === "exports" && (
              <div data-merge-exports className="text-xs text-slate-300 space-y-1">
                <p className="text-slate-400">Merged files downloaded for this file and not yet marked as saved in its place (sent, not confirmed):</p>
                {(review.exports ?? []).length === 0 && <p className="text-slate-500">None left.</p>}
                {(review.exports ?? []).map((e) => (
                  <div key={e.id} className="flex flex-wrap items-center gap-2">
                    <span>{new Date(e.exportedAt).toLocaleString(undefined, { hour12: false })} · {e.rangeStart} to {e.rangeEnd} · {e.cells} changed cell{e.cells === 1 ? "" : "s"}</span>
                    <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} disabled={saving || busy} onClick={() => void confirmSaved(e)}>Mark as saved</button>
                  </div>
                ))}
              </div>
            )}
            {panel === "details" && (
              <div data-merge-details className="space-y-2 text-xs text-slate-400">
                <p className="text-sm text-slate-300">
                  {review.rows.length} difference{review.rows.length === 1 ? "" : "s"} from the schedule
                  {(review.rejectedEarlier ?? 0) > 0 && <span className="text-orange-300" title="Changes this file proposed before and you rejected (YoSched's value was kept). They are asked again only if the file proposes something else."> · {review.rejectedEarlier} rejected earlier, not shown again</span>}
                </p>
                {review.layout.source === "saved" && review.layout.why !== "one" && (
                  <p>
                    {review.layout.why === "sheets-differ" ? `The sheets have different columns (${(review.layout.sheets ?? []).join(", ")}), so no saved layout was used.`
                      : review.layout.why === "two-match" ? "Two saved layouts fit this file, so neither was used."
                      : "No saved layout fits this file; columns were matched by their headers."}
                  </p>
                )}
                {review.layout.why === "one" && <p>Using the saved layout &quot;{review.layout.name}&quot;.</p>}
                {!review.listColumnsCompared && <p className="text-slate-500">List columns are not compared yet; they are never merged.</p>}
                {(review.listDiffs?.length ?? 0) > 0 && (
                  <details>
                    <summary className="cursor-pointer text-amber-300">{review.listDiffs!.length} list-column cell{review.listDiffs!.length === 1 ? "" : "s"} differ from YoSched (shown only; list columns are never merged or written to the merged file)</summary>
                    <ul className="list-disc pl-5 mt-1 space-y-0.5">
                      {review.listDiffs!.map((d, i) => (
                        <li key={i}>{d.date}: the file has &quot;{d.text}&quot;
                          {d.onlyInFile.length > 0 && <> · only in the file: {d.onlyInFile.map(initials).join(", ")}</>}
                          {d.onlyInYoSched.length > 0 && <> · only in YoSched: {d.onlyInYoSched.map(initials).join(", ")}</>}
                          {d.unknown.length > 0 && <> · not known: {d.unknown.join(", ")}</>}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                {((review.staffShown?.length ?? 0) + (review.dedShown?.length ?? 0)) > 0 && (
                  <details>
                    <summary className="cursor-pointer text-amber-300">{(review.staffShown?.length ?? 0) + (review.dedShown?.length ?? 0)} cell{(review.staffShown?.length ?? 0) + (review.dedShown?.length ?? 0) === 1 ? "" : "s"} differ in columns Settings do not import (shown only; never merged, and left as they are in a merged file in your own layout)</summary>
                    <ul className="list-disc pl-5 mt-1 space-y-0.5">
                      {(review.dedShown ?? []).map((d, i) => (
                        <li key={`d${i}`}>{d.date}, {code(d.shiftTypeId)} column: the file has &quot;{d.text}&quot;
                          {d.onlyInFile.length > 0 && <> · only in the file: {d.onlyInFile.map(initials).join(", ")}</>}
                          {d.onlyInYoSched.length > 0 && <> · only in YoSched: {d.onlyInYoSched.map(initials).join(", ")}</>}
                          {d.unknown.length > 0 && <> · not known: {d.unknown.join(", ")}</>}
                        </li>
                      ))}
                      {(review.staffShown ?? []).map((d, i) => (
                        <li key={`s${i}`}>{d.date}, {initials(d.staffId)}: the file has &quot;{d.file}&quot;, YoSched has {code(d.yosched)}</li>
                      ))}
                    </ul>
                  </details>
                )}
                {review.flags.length > 0 && (
                  <details>
                    <summary className="cursor-pointer text-amber-300">{review.flags.length} thing{review.flags.length === 1 ? "" : "s"} in the file to look at</summary>
                    <ul className="list-disc pl-5 mt-1 space-y-0.5">{review.flags.map((f, i) => <li key={i}>{f.message}</li>)}</ul>
                  </details>
                )}
                {review.staffWithoutColumn.length > 0 && <p>No column of their own in the file: {noColumnText(review.staffWithoutColumn, review.sheets?.length ?? 0, initials)}.</p>}
                {(review.staffOnlyInLists?.length ?? 0) > 0 && <p>{listsOnlyText(review.staffOnlyInLists!, review.sheets?.length ?? 0, initials)}.</p>}
                {review.countDiffs.length > 0 && (
                  <p>{review.countDiffs.length} count{review.countDiffs.length === 1 ? "" : "s"} in the file differ from YoSched&apos;s; counts are worked out again from the schedule, never imported or written to the merged file.</p>
                )}
                <p className="text-slate-500">
                  The merged file holds YoSched&apos;s values as they are when you download it
                  {start?.outputFormat === "original"
                    ? ", written into your own file: only the matched cells change; everything else stays as it was (in a CSV, only quote marks may differ)."
                    : ": whole months in YoSched's Excel layout, or the chosen days for a CSV (in the CSV's own format)."}
                  {" "}Downloading does not record that the file was replaced.
                </p>
                <p className="text-slate-500">Show on schedule records where YoSched and the file already agree, so the next merge can tell a change on one side from a conflict.</p>
              </div>
            )}
          </div>
        )}
        {asking && kept && (
          <div data-merge-reconcile ref={reconcileRef}>
            <p className="mb-4 mt-[10px] text-[13px] text-[#94a3b8]">Reconcile the following discrepancies:</p>
            {askRows.map((row) => {
              const why = notKeptWhy(row, rstate, { mayRemember: !!kept.mayRemember, headers: kept.headers });
              const note = why && why !== "no-permission" ? <span className="basis-full text-[12px] text-[#64748b]">{NOT_KEPT_TEXT[why]}</span> : null;
              if (row.kind === "shift" || row.kind === "staff") {
                const isShift = row.kind === "shift";
                const u = (isShift ? kept.unknownCodes : kept.unknownNames)?.find((x) => x.normalized === row.key);
                const value = (isShift ? codes : names)[row.key] ?? "";
                const set = isShift ? setCodes : setNames;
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
                    <PairSelect value={value} none="" options={options} onChange={(v) => { invalidate(); set((c) => { const n = { ...c }; if (v === "") delete n[row.key]; else n[row.key] = v; return n; }); }} />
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
                    <PairSelect value={JSON.stringify(columns[row.key] ?? "")} none={none} options={options} onChange={(s) => { const v = JSON.parse(s); invalidate(); setColumns((c) => { const n = { ...c }; if (v === "") delete n[row.key]; else n[row.key] = v; return n; }); }} />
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
                  <PairSelect value={dateCols[row.key] === undefined ? "" : String(dateCols[row.key])} none="" options={options} onChange={(v) => { invalidate(); setDateCols((d) => { const n = { ...d }; if (v === "") delete n[row.key]; else n[row.key] = Number(v); return n; }); }} />
                </label>
              );
            })}
            {rememberNote && <p className="mt-2 text-[12px] text-[#fbbf24]">{rememberNote}</p>}
            {!kept.mayRemember && <p className="mt-2 text-[12px] text-[#64748b]">Your pairings apply to this merge only: remembering them needs permission to edit Settings.</p>}
          </div>
        )}
        {kept && askRows.length === 0 && rememberNote && <p className="text-xs text-amber-300">{rememberNote}</p>}
        {file && (left > 0 || (need !== null && mustAnswer(need))) && (
          <p data-merge-asks className="text-[12px] text-[#64748b]">{need?.nothingCompared ? needText(need) : left > 0 ? footerText(askRows) : need && mustAnswer(need) ? needText(need) : ""}</p>
        )}
        </div>

        {/* Card #1018 L1: the mockup's bottom row (.go): the one Show button, and More ▾ (portaled menu). */}
        <div data-merge-go className="mt-5 flex items-center gap-3">
          {/* Card #993 P3a: one button compares and shows the changes on the schedule. */}
          <button data-merge-show-now type="button" className="rounded-lg bg-[#c2410c] px-4 py-[9px] text-[14px] font-semibold text-[#ffedd5] hover:bg-[#9a3412] disabled:opacity-40 disabled:hover:bg-[#c2410c]" disabled={showOff} onClick={() => void showNow()}>
            {busy ? "Reading…" : staging ? "Storing…" : "Show on schedule"}
          </button>
          {/* Card #993 P5-3: what the second screen held. Opening it reads what its items need. */}
          <MergeMoreMenu className="ml-auto" items={moreItems} onOpen={openMore} onOpenChange={setMoreOpen} />
        </div>

        {pairingsOpen && (
          <MergePairingsDialog staff={staff} shiftTypes={shiftTypes} onLoaded={pairingsLoaded}
            onClose={(changed) => { setPairingsOpen(false); if (changed.length) forgetPairings(changed); }} />
        )}
        {/* Card #993 P5-3: the history window the FM bar opens too; an Undo drops what was read here. */}
        {historyOpen && (
          <MergeHistoryDialog onClose={() => setHistoryOpen(false)} disabled={saving} onBeforeUndo={invalidate} onBusy={setSaving}
            onUndone={() => (onUndone ? onUndone() : window.location.reload())} />
        )}
      </div>
    </div>
  );
}
