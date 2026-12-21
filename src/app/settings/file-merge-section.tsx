"use client";

/**
 * Card #611 slice 3: Settings › File merge. The defaults a merge with an outside schedule file
 * starts from, the files YoSched has merged with (and the values both sides last agreed on),
 * the saved column layouts, and other header names a person's column may carry.
 * Every gate reads the last SAVED state (never page-load props); every reply is bound to the
 * record it was sent for, so a late reply never lands in another record's form.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  MERGE_BOUNDS, MERGE_DAY_COLUMN, MERGE_EXTRA_PERMISSIONS, MERGE_HARD_RULE_MODES,
  MERGE_PICKS, MERGE_RANGE_RULES, MERGE_BLANK_EXPORT, MERGE_STAFF_KEYS, NUMBER_LABELS, type MergeSettings,
} from "@/lib/merge-settings";
import { DATE_COLUMN_FORMATS, type DateColumnFormat } from "@/lib/print-layout";
import { aliasesFromText, fromDraft, NUMBER_KEYS, toDraft, type FileMergeDraft } from "./file-merge-form";
import { AdminKeysList } from "../connector-keys-list";

export type FileMergeStatus = "idle" | "saving" | "saved" | "error";
type Person = { id: string; name: string; initials: string };
type Saved = { settings: MergeSettings; updatedAt: string | null };
type FileRow = { id: string; name: string; layoutId: string | null; updatedAt: string; agreedCount: number; columnCount?: number };
type LayoutRow = { id: string; name: string; columns: Record<string, unknown>; updatedAt: string };

const INPUT = "bg-slate-800 border border-slate-600 rounded px-2 py-1 text-sm text-slate-100 disabled:opacity-50";
const BTN_SAVE = "px-3 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 disabled:opacity-40 rounded text-white";
const BTN_PLAIN = "px-3 py-1.5 text-xs bg-slate-700 hover:bg-slate-600 disabled:opacity-40 rounded text-slate-200";
const BTN_DANGER = "px-3 py-1.5 text-xs bg-red-700/80 hover:bg-red-600 disabled:opacity-40 rounded text-white";
// Card #1091 (owner, 2026-12-21): File Import in panels, in the styles other Settings sections use (Auto-Generation
// Priority, Staff Column Ordering): a bordered panel, a small uppercase title, then sub-headings inside it.
const PANEL = "bg-slate-900/40 border border-slate-700/40 rounded-lg p-4";
const PANEL_TITLE = "text-[11px] font-semibold uppercase tracking-wide text-slate-500 mb-2";
// The sub-headings stay h3: Settings search indexes h3 (settings-search.tsx CONTROL_SELECTOR), so "Saved column
// layouts" and the rest stay findable (review #7894). The panel titles are h3 too, so each panel is found by its title.
const H3 = "text-sm font-semibold text-slate-200 mt-4 mb-1";
const H3_FIRST = "text-sm font-semibold text-slate-200 mb-1";
const HELP = "text-xs text-slate-500";

const RANGE_LABELS: Record<(typeof MERGE_RANGE_RULES)[number], string> = {
  "this-month": "This month",
  "next-month": "Next month",
  "next-pay-period": "The next pay period",
  days: "A number of days from today",
};
const PICK_LABELS: Record<(typeof MERGE_PICKS)[number], string> = { ask: "Ask each time", yosched: "Keep YoSched's", file: "Take the file's" };
const PICK_FIELDS = [
  ["pickYoschedOnly", "Changed only in YoSched"],
  ["pickFileOnly", "Changed only in the file"],
  ["pickConflict", "Changed on both sides"],
  ["pickFirstSync", "First import of a file (nothing agreed yet)"],
] as const;
const BLANK_LABELS: Record<(typeof MERGE_BLANK_EXPORT)[number], string> = { fill: "Fill them with YoSched's value", leave: "Leave them blank" };
const STAFF_KEY_LABELS: Record<(typeof MERGE_STAFF_KEYS)[number], string> = { initials: "Initials", name: "Name" };
const DAY_COLUMN_LABELS: Record<(typeof MERGE_DAY_COLUMN)[number], string> = { auto: "Find it by its header", none: "The file has no day column" };
const HARD_RULE_LABELS: Record<(typeof MERGE_HARD_RULE_MODES)[number], string> = { warn: "Warn, and let the import go ahead", block: "Block the import" };
const PERMISSION_LABELS: Record<(typeof MERGE_EXTRA_PERMISSIONS)[number], string> = {
  "schedule:auto": "who can also run Auto-schedule",
  "settings:edit": "who can also edit Settings",
  "data:backup": "who can also make backups",
};

type Reply = { ok: boolean; status: number; body: Record<string, unknown> | null };
async function call(url: string, method = "GET", body?: unknown): Promise<Reply> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return { ok: res.ok, status: res.status, body: json };
}
const why = (r: Reply) => (typeof r.body?.error === "string" ? r.body.error : `The server answered ${r.status}.`);

export function FileMergePanel({ canEdit, people, dedicated, shifts = [], onStatus }: {
  canEdit: boolean;
  people: readonly Person[];
  /** Card #631: the dedicated columns (ICU, CARD, ...) in shift order. */
  dedicated: readonly { id: string; code: string }[];
  /** Card #629 slice 2: every shift type, for its other codes. */
  shifts?: readonly { id: string; code: string }[];
  onStatus: (status: FileMergeStatus, error?: string) => void;
}) {
  const [saved, setSaved] = useState<Saved | null>(null);
  const [draft, setDraft] = useState<FileMergeDraft | null>(null);
  const [files, setFiles] = useState<FileRow[]>([]);
  const [layouts, setLayouts] = useState<LayoutRow[]>([]);
  const [aliases, setAliases] = useState<Record<string, string[]>>({});
  const [codeAliases, setCodeAliases] = useState<Record<string, string[]>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  // The version the settings draft was made from: a reload keeps the draft only while it holds.
  const draftBase = useRef<string | null | undefined>(undefined);

  const report = useCallback((r: Reply | null, e?: unknown) => {
    if (r && r.ok) { onStatus("saved"); return; }
    onStatus("error", r ? why(r) : e instanceof Error ? e.message : "Failed");
  }, [onStatus]);

  const loadAll = useCallback(async () => {
    try {
      const [s, f, l, a, c] = await Promise.all([
        call("/api/settings/file-merge"), call("/api/settings/file-merge/files"),
        call("/api/settings/file-merge/layouts"), call("/api/settings/file-merge/aliases"),
        call("/api/settings/file-merge/code-aliases"),
      ]);
      if (!mounted.current) return;
      const bad = [s, f, l, a, c].find((r) => !r.ok);
      if (bad) { setLoadError(why(bad)); return; }
      const next = s.body as unknown as Saved;
      setSaved(next);
      if (draftBase.current !== next.updatedAt) { draftBase.current = next.updatedAt; setDraft(toDraft(next.settings)); }
      setFiles((f.body?.files ?? []) as FileRow[]);
      setLayouts((l.body?.layouts ?? []) as LayoutRow[]);
      setAliases((a.body?.aliases ?? {}) as Record<string, string[]>);
      setCodeAliases((c.body?.aliases ?? {}) as Record<string, string[]>);
      setLoadError(null);
    } catch (e) {
      if (mounted.current) setLoadError(e instanceof Error ? e.message : "Could not load the File import settings.");
    }
  }, []);
  useEffect(() => { void loadAll(); }, [loadAll]);

  /** One write at a time; a 409 reloads everything from the server. */
  async function write(run: () => Promise<Reply>, after?: (r: Reply) => void) {
    setBusy(true);
    onStatus("saving");
    try {
      const r = await run();
      if (!mounted.current) return;
      report(r);
      if (r.ok) after?.(r);
      else if (r.status === 409 || r.status === 404) await loadAll();
    } catch (e) {
      if (mounted.current) report(null, e);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  if (loadError) {
    return (
      <div className="text-sm text-red-400">
        {loadError} <button type="button" className={BTN_PLAIN} onClick={() => void loadAll()}>Try again</button>
      </div>
    );
  }
  if (!saved || !draft) return <p className="text-sm text-slate-400">Loading…</p>;

  const off = !canEdit || busy;
  const dirty = JSON.stringify(fromDraft(draft)) !== JSON.stringify(saved.settings);
  const set = <K extends keyof FileMergeDraft>(k: K, v: FileMergeDraft[K]) => setDraft({ ...draft, [k]: v });
  const select = <K extends keyof FileMergeDraft>(k: K, labels: Record<string, string>) => (
    <select className={INPUT} disabled={off} value={draft[k] as string} onChange={(e) => set(k, e.target.value as FileMergeDraft[K])}>
      {Object.entries(labels).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    </select>
  );
  const row = (label: string, control: React.ReactNode, help?: string) => (
    <label className="grid grid-cols-1 sm:grid-cols-[16rem_1fr] gap-1 sm:gap-3 py-1.5 text-sm text-slate-300 items-start">
      <span>{label}</span>
      <span>{control}{help && <span className={`block mt-1 ${HELP}`}>{help}</span>}</span>
    </label>
  );
  const number = (k: (typeof NUMBER_KEYS)[number], help?: string) =>
    row(NUMBER_LABELS[k], (
      <input type="text" inputMode="numeric" className={`${INPUT} w-28`} disabled={off} value={draft[k]} onChange={(e) => set(k, e.target.value)} />
    ), help ?? `${MERGE_BOUNDS[k][0]} to ${MERGE_BOUNDS[k][1]}.`);
  const toggleFormat = (f: DateColumnFormat) =>
    set("dateFormats", draft.dateFormats.includes(f) ? draft.dateFormats.filter((x) => x !== f) : [...draft.dateFormats, f]);

  return (
    <div className="space-y-4">
      <section data-file-import-panel="Starting an import" className={PANEL}>
      <h3 className={PANEL_TITLE}>Starting an import</h3>
      <h3 className={H3_FIRST}>Date range</h3>
      {row("The range an import starts with", select("rangeRule", RANGE_LABELS), "The person importing can change it each time.")}
      {draft.rangeRule === "days" && number("rangeDays")}

      <h3 className={H3}>What each difference starts as</h3>
      {PICK_FIELDS.map(([k, label]) => <div key={k}>{row(label, select(k, PICK_LABELS))}</div>)}
      <p className={HELP}>Show on the schedule leaves out the differences set to Keep YoSched&apos;s. Approve takes the file&apos;s value where it is set to Take the file&apos;s, and asks you cell by cell where it is set to Ask each time. A file that disagrees with itself always asks.</p>
      </section>

      <section data-file-import-panel="Reading the file" className={PANEL}>
      <h3 className={PANEL_TITLE}>Reading the file</h3>
      {row("Match a person's column by", select("staffMatchKey", STAFF_KEY_LABELS), "Other names a column may carry are set below, per person.")}
      {row("Date column headers", (
        <textarea className={`${INPUT} w-full h-16`} disabled={off} value={draft.dateHeaders} onChange={(e) => set("dateHeaders", e.target.value)} />
      ), "One per line. Leave empty to use the export's own header.")}
      {row("Day column", select("dayColumn", DAY_COLUMN_LABELS))}
      {draft.dayColumn === "auto" && row("Day column headers", (
        <textarea className={`${INPUT} w-full h-16`} disabled={off} value={draft.dayHeaders} onChange={(e) => set("dayHeaders", e.target.value)} />
      ), "One per line. Leave empty to use the export's own header.")}
      {row("Date formats the file may use", (
        <span className="flex flex-wrap gap-3">
          {DATE_COLUMN_FORMATS.map((f) => (
            <span key={f} className="inline-flex items-center gap-1">
              <input type="checkbox" disabled={off} checked={draft.dateFormats.includes(f)} onChange={() => toggleFormat(f)} />{f}
            </span>
          ))}
        </span>
      ), "None checked: the format set under Date Columns. A date that could be read two ways is flagged, never guessed.")}
      {row("Sheet names", (
        <input type="text" className={`${INPUT} w-64`} disabled={off} value={draft.sheetNamePattern} placeholder="{MON} {YYYY}" onChange={(e) => set("sheetNamePattern", e.target.value)} />
      ), "Blank: the export's own sheet names. Use {MON}, {MONTH}, {MM} or {M} for the month and {YYYY} for the year.")}
      {number("headerSearchRows")}
      {row("Between names", (
        <input type="text" className={`${INPUT} w-24`} disabled={off} value={draft.nameSeparators} maxLength={8} placeholder="," aria-label="Characters between names in a list cell" onChange={(e) => set("nameSeparators", e.target.value)} />
      ), "The characters, besides spaces, that sit between names in a dedicated or list column. Add : to read \"AB:CD\" as AB and CD. Punctuation only, at most 8.")}

      <h3 className={H3}>Columns imported</h3>
      <div className="space-y-1 text-sm text-slate-300">
        <label className="flex items-center gap-2">
          <input type="checkbox" className="rounded border-slate-600 w-4 h-4 disabled:opacity-50" disabled={off} checked={draft.importStaffColumns} onChange={(e) => set("importStaffColumns", e.target.checked)} />
          Staff columns (each person&apos;s own column)
        </label>
        {dedicated.map((d) => (
          <label key={d.id} className="flex items-center gap-2">
            <input type="checkbox" className="rounded border-slate-600 w-4 h-4 disabled:opacity-50" disabled={off} checked={!draft.skipDedicatedIds.includes(d.id)}
              onChange={(e) => set("skipDedicatedIds", e.target.checked ? draft.skipDedicatedIds.filter((x) => x !== d.id) : [...draft.skipDedicatedIds, d.id])} />
            {d.code} column
          </label>
        ))}
        <p className="text-xs text-slate-500">A column not ticked is still compared and shown, but never imported, and an export in your own layout leaves it as it is. List columns and count columns are never imported.</p>
        {!draft.importStaffColumns && dedicated.every((d) => draft.skipDedicatedIds.includes(d.id)) && <p className="text-xs text-amber-300">Nothing will be imported.</p>}
        <label className="flex items-center gap-2 pt-2">
          <input type="checkbox" className="rounded border-slate-600 w-4 h-4 disabled:opacity-50" disabled={off} checked={draft.askListNames} onChange={(e) => set("askListNames", e.target.checked)} />
          Ask about names YoSched can&apos;t read in list columns (such as OTHER)
        </label>
        <p className="text-xs text-slate-500">Off: a list column only shows how it differs from YoSched. Dedicated columns always ask, since they can be imported.</p>
      </div>

      </section>

      <section data-file-import-panel="Export and rules" className={PANEL}>
      <h3 className={PANEL_TITLE}>Export and rules</h3>
      {/* Card #1030 S2: the layout is chosen in Export itself (the stored outputFormat stays, for older tabs). */}
      <h3 className={H3_FIRST}>Export in the original file&apos;s layout</h3>
      {row("Blank cells in the file", select("exportBlankCells", BLANK_LABELS))}
      {row("New file name", (
        <input type="text" className={`${INPUT} w-64`} disabled={off} value={draft.fileNamePattern} onChange={(e) => set("fileNamePattern", e.target.value)} />
      ), "{original} is the imported file's name and {date} is today.")}

      <h3 className={H3}>Rules and access</h3>
      {row("An import that breaks a hard rule", select("hardRuleMode", HARD_RULE_LABELS))}
      {row("File values on the schedule", (
        <select className={INPUT} disabled={off} value={draft.fileProposalMode} onChange={(e) => set("fileProposalMode", e.target.value as FileMergeDraft["fileProposalMode"])}>
          <option value="ignore">Ignore until approved</option>
          <option value="prefer">Prefer the file&apos;s value</option>
        </select>
      ), "Prefer: Auto Schedule leans toward a file value still waiting on the schedule, as it does for a soft request, but never stores it. Days where the files disagree are skipped. Live mode uses them only for people who may import.")}
      {row("Who may import", (
        <select className={INPUT} disabled={off} value={draft.extraPermission} onChange={(e) => set("extraPermission", e.target.value)}>
          <option value="">Anyone who can edit the schedule</option>
          {MERGE_EXTRA_PERMISSIONS.map((p) => <option key={p} value={p}>Anyone who can edit the schedule {PERMISSION_LABELS[p]}</option>)}
        </select>
      ))}

      </section>

      <section data-file-import-panel="Spreadsheet connector" className={PANEL}>
      <h3 className={PANEL_TITLE}>Spreadsheet connector</h3>
      <div className="space-y-1 text-sm">
        <label className="flex items-center gap-2">
          <input type="checkbox" className="rounded border-slate-600 w-4 h-4 disabled:opacity-50" disabled={off} checked={draft.connectorEnabled} onChange={(e) => set("connectorEnabled", e.target.checked)} />
          Let a desktop spreadsheet reach the schedule with a connector key
        </label>
        <p className="text-xs text-slate-500">Each person who may import makes their own key in Import/Export › Connect, with their password. Off: Connect is not in the menu, every key is refused, and none is deleted.</p>
        <p data-connector-setting-notice className="text-xs text-amber-200/90">The connector is a macro: code that runs in Excel on each person&apos;s computer and sends their workbook here. Check your organization&apos;s rules on macros before you turn it on. Import and Export work without it.</p>
      </div>
      {number("connectorKeyDays", "A new key stops working after this many days at most.")}
      {number("connectorFileHours", "A workbook sent from a spreadsheet waits this long for its person's Import, then it is deleted.")}
      {number("connectorGetKeyDays", "A key that may also Get from YoSched (read the cells YoSched would write) stops working after this many days at most.")}
      {number("connectorWritesMinutes", "Cells prepared for Get from YoSched can be read by the spreadsheet for this long.")}
      {/* Card #1091: everyone's keys (users:edit; nothing for anyone else). Not part of the settings draft. */}
      <div data-file-import-keys>
        <AdminKeysList header={<>
          <h3 className={H3}>Keys</h3>
          <p className={`${HELP} mb-1`}>Each person&apos;s connector keys in this schedule. Revoking one stops it at once, even while the connector is off.</p>
        </>} />
      </div>
      </section>

      <section data-file-import-panel="Limits and keeping" className={PANEL}>
      <h3 className={PANEL_TITLE}>Limits and keeping</h3>
      {number("maxUploadMb")}
      {number("maxUnzippedMb")}
      {number("maxSheets")}
      {number("maxRows")}
      {number("maxCells")}
      {number("historyDays")}
      {number("fileDays")}
      </section>

      <div className="flex items-center gap-2" data-file-import-save>
        <button type="button" className={BTN_SAVE} disabled={off || !dirty} onClick={() => void write(
          () => call("/api/settings/file-merge", "PUT", { settings: { ...fromDraft(draft), skipDedicatedIds: draft.skipDedicatedIds.filter((id) => dedicated.some((d) => d.id === id)) }, updatedAtAtLoad: saved.updatedAt }),
          (r) => { const next = r.body as unknown as Saved; setSaved(next); draftBase.current = next.updatedAt; setDraft(toDraft(next.settings)); },
        )}>Save</button>
        <button type="button" className={BTN_PLAIN} disabled={off || !dirty} onClick={() => setDraft(toDraft(saved.settings))}>Cancel</button>
        <span className={HELP}>Saves the settings above.</span>
      </div>

      <section data-file-import-panel="Files and names" className={PANEL}>
      <h3 className={PANEL_TITLE}>Files and names</h3>
      <p className={HELP}>Each item below saves on its own.</p>
      <FilesBlock files={files} layouts={layouts} off={off} write={write} setFiles={setFiles} />
      <LayoutsBlock layouts={layouts} off={off} write={write} setLayouts={setLayouts} setFiles={setFiles} />
      <AliasesBlock people={people} aliases={aliases} off={off} write={write} setAliases={setAliases} />
      <CodeAliasesBlock shifts={shifts} aliases={codeAliases} off={off} write={write} setAliases={setCodeAliases} />
      </section>
    </div>
  );
}

type Write = (run: () => Promise<Reply>, after?: (r: Reply) => void) => Promise<void>;

function FilesBlock({ files, layouts, off, write, setFiles }: {
  files: FileRow[]; layouts: LayoutRow[]; off: boolean; write: Write; setFiles: React.Dispatch<React.SetStateAction<FileRow[]>>;
}) {
  // An edit counts only while the file is still the version it was made from (a reload drops it).
  const [edits, setEdits] = useState<Record<string, { name: string; layoutId: string; base: string }>>({});
  const [newName, setNewName] = useState("");
  const [newLayout, setNewLayout] = useState("");
  const layoutSelect = (value: string, onChange: (v: string) => void) => (
    <select className={INPUT} disabled={off} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">No saved layout</option>
      {layouts.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
    </select>
  );
  return (
    <>
      <h3 className={H3}>Files</h3>
      <p className={HELP}>Each file YoSched imports keeps the values both sides last agreed on, so a change made on one side is told apart from a conflict.</p>
      <div className="space-y-2 mt-2">
        {files.map((f) => {
          const own = edits[f.id];
          const e = own && own.base === f.updatedAt ? own : { name: f.name, layoutId: f.layoutId ?? "", base: f.updatedAt };
          const changed = e.name !== f.name || e.layoutId !== (f.layoutId ?? "");
          const setE = (next: Partial<typeof e>) => setEdits({ ...edits, [f.id]: { ...e, ...next } });
          return (
            <div key={f.id} className="flex flex-wrap items-center gap-2 text-sm">
              <input type="text" className={`${INPUT} w-64`} disabled={off} value={e.name} onChange={(ev) => setE({ name: ev.target.value })} />
              {layoutSelect(e.layoutId, (v) => setE({ layoutId: v }))}
              <span className={HELP}>{f.agreedCount} agreed value{f.agreedCount === 1 ? "" : "s"}</span>
              {/* Card #1021: the column answers a Show remembered for this file (an older server sends none). */}
              {f.columnCount !== undefined && <span className={HELP} data-file-columns={f.id}>{f.columnCount} remembered column{f.columnCount === 1 ? "" : "s"}</span>}
              <button type="button" className={BTN_SAVE} disabled={off || !changed} onClick={() => void write(
                () => call(`/api/settings/file-merge/files/${encodeURIComponent(f.id)}`, "PUT", { name: e.name, layoutId: e.layoutId || null, updatedAtAtLoad: f.updatedAt }),
                (r) => {
                  const saved = r.body?.file as FileRow;
                  setFiles((all) => all.map((x) => (x.id === f.id ? saved : x)));
                  setEdits((all) => { const { [f.id]: _gone, ...rest } = all; void _gone; return rest; });
                },
              )}>Save</button>
              <button type="button" className={BTN_DANGER} disabled={off} onClick={() => {
                if (!window.confirm(`Forget "${f.name}"? Its ${f.agreedCount} agreed values are deleted, so its next import asks about every difference. Its import history stays.`)) return;
                void write(
                  () => call(`/api/settings/file-merge/files/${encodeURIComponent(f.id)}`, "DELETE", { updatedAtAtLoad: f.updatedAt }),
                  () => setFiles((all) => all.filter((x) => x.id !== f.id)),
                );
              }}>Forget</button>
              {f.columnCount !== undefined && f.columnCount > 0 && (
                <button type="button" className={BTN_PLAIN} disabled={off} data-forget-columns={f.id} onClick={() => {
                  if (!window.confirm(`Forget the columns remembered for "${f.name}"? Its next import asks what each column is again. Its agreed values stay.`)) return;
                  void write(
                    () => call(`/api/settings/file-merge/files/${encodeURIComponent(f.id)}/columns`, "DELETE", {}),
                    () => setFiles((all) => all.map((x) => (x.id === f.id ? { ...x, columnCount: 0 } : x))),
                  );
                }}>Forget columns</button>
              )}
            </div>
          );
        })}
        {files.length === 0 && <p className={HELP}>No files yet. A file is added the first time you import it, or here.</p>}
        <div className="flex flex-wrap items-center gap-2 text-sm pt-1">
          <input type="text" className={`${INPUT} w-64`} disabled={off} value={newName} placeholder="A name for the file" onChange={(e) => setNewName(e.target.value)} />
          {layoutSelect(newLayout, setNewLayout)}
          <button type="button" className={BTN_PLAIN} disabled={off || !newName.trim()} onClick={() => void write(
            () => call("/api/settings/file-merge/files", "POST", { name: newName, layoutId: newLayout || null }),
            (r) => { setFiles((all) => [...all, r.body?.file as FileRow]); setNewName(""); setNewLayout(""); },
          )}>Add</button>
        </div>
      </div>
    </>
  );
}

function LayoutsBlock({ layouts, off, write, setLayouts, setFiles }: {
  layouts: LayoutRow[]; off: boolean; write: Write;
  setLayouts: React.Dispatch<React.SetStateAction<LayoutRow[]>>; setFiles: React.Dispatch<React.SetStateAction<FileRow[]>>;
}) {
  return (
    <>
      <h3 className={H3}>Saved column layouts</h3>
      <p className={HELP}>A layout says what each column of a file is. Layouts are saved while importing, and used again for a file with the same headers.</p>
      <div className="space-y-2 mt-2">
        {layouts.map((l) => (
          <div key={l.id} className="flex flex-wrap items-center gap-2 text-sm text-slate-300">
            <span className="w-64 truncate">{l.name}</span>
            <span className={HELP}>{Object.keys(l.columns).length} columns</span>
            <button type="button" className={BTN_DANGER} disabled={off} onClick={() => {
              if (!window.confirm(`Delete the layout "${l.name}"? Files that use it keep their agreed values.`)) return;
              void write(
                () => call(`/api/settings/file-merge/layouts/${encodeURIComponent(l.id)}`, "DELETE", { updatedAtAtLoad: l.updatedAt }),
                () => {
                  setLayouts((all) => all.filter((x) => x.id !== l.id));
                  setFiles((all) => all.map((f) => (f.layoutId === l.id ? { ...f, layoutId: null } : f)));
                },
              );
            }}>Delete</button>
          </div>
        ))}
        {layouts.length === 0 && <p className={HELP}>No saved layouts yet.</p>}
      </div>
    </>
  );
}

function AliasesBlock({ people, aliases, off, write, setAliases }: {
  people: readonly Person[]; aliases: Record<string, string[]>; off: boolean; write: Write;
  setAliases: React.Dispatch<React.SetStateAction<Record<string, string[]>>>;
}) {
  const [staffId, setStaffId] = useState("");
  // The text being edited belongs to one person; switching person starts from that person's saved list.
  const [edit, setEdit] = useState<{ staffId: string; text: string; base: string } | null>(null);
  const savedList = aliases[staffId] ?? [];
  const savedText = savedList.join("\n");
  const text = edit && edit.staffId === staffId && edit.base === savedText ? edit.text : savedText;
  const changed = text !== savedText;
  return (
    <>
      <h3 className={H3}>Other names in a person&apos;s column header</h3>
      <p className={HELP}>A file may head a person&apos;s column with a name other than YoSched&apos;s (&quot;Dr Baker&quot;). A name can belong to one person only.</p>
      <div className="flex flex-wrap items-start gap-2 mt-2 text-sm">
        <select className={INPUT} disabled={off} value={staffId} onChange={(e) => setStaffId(e.target.value)}>
          <option value="">Choose a person</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>{p.initials} · {p.name}{aliases[p.id]?.length ? ` (${aliases[p.id].length})` : ""}</option>
          ))}
        </select>
        {staffId && (
          <>
            <textarea className={`${INPUT} w-64 h-20`} disabled={off} value={text} placeholder="One name per line" onChange={(e) => setEdit({ staffId, text: e.target.value, base: savedText })} />
            <button type="button" className={BTN_SAVE} disabled={off || !changed} onClick={() => {
              const forId = staffId;
              void write(
                () => call("/api/settings/file-merge/aliases", "PUT", { staffId: forId, aliases: aliasesFromText(text), aliasesAtLoad: savedList }),
                (r) => {
                  setAliases((all) => ({ ...all, [forId]: (r.body?.aliases ?? []) as string[] }));
                  setEdit((cur) => (cur && cur.staffId === forId ? null : cur));
                },
              );
            }}>Save</button>
          </>
        )}
      </div>
    </>
  );
}

/** Card #629 slice 2: other codes a file may write for a shift type ("PREOP" for PRE). */
function CodeAliasesBlock({ shifts, aliases, off, write, setAliases }: {
  shifts: readonly { id: string; code: string }[]; aliases: Record<string, string[]>; off: boolean; write: Write;
  setAliases: React.Dispatch<React.SetStateAction<Record<string, string[]>>>;
}) {
  const [shiftTypeId, setShiftTypeId] = useState("");
  // The text being edited belongs to one shift type; switching starts from that one's saved list.
  const [edit, setEdit] = useState<{ shiftTypeId: string; text: string; base: string } | null>(null);
  const savedList = aliases[shiftTypeId] ?? [];
  const savedText = savedList.join("\n");
  const text = edit && edit.shiftTypeId === shiftTypeId && edit.base === savedText ? edit.text : savedText;
  const changed = text !== savedText;
  if (shifts.length === 0) return null;
  return (
    <>
      <h3 className={H3}>Other codes for a shift</h3>
      <p className={HELP}>A file may write a shift with a code other than YoSched&apos;s (&quot;PREOP&quot; for PRE). A code can mean one shift only, and a real shift code always means that shift.</p>
      <div className="flex flex-wrap items-start gap-2 mt-2 text-sm">
        <select className={INPUT} disabled={off} value={shiftTypeId} onChange={(e) => setShiftTypeId(e.target.value)}>
          <option value="">Choose a shift</option>
          {shifts.map((t) => (
            <option key={t.id} value={t.id}>{t.code}{aliases[t.id]?.length ? ` (${aliases[t.id].length})` : ""}</option>
          ))}
        </select>
        {shiftTypeId && (
          <>
            <textarea className={`${INPUT} w-64 h-20`} disabled={off} value={text} placeholder="One code per line" onChange={(e) => setEdit({ shiftTypeId, text: e.target.value, base: savedText })} />
            <button type="button" className={BTN_SAVE} disabled={off || !changed} onClick={() => {
              const forId = shiftTypeId;
              void write(
                () => call("/api/settings/file-merge/code-aliases", "PUT", { shiftTypeId: forId, aliases: aliasesFromText(text), aliasesAtLoad: savedList }),
                (r) => {
                  setAliases((all) => ({ ...all, [forId]: (r.body?.aliases ?? []) as string[] }));
                  setEdit((cur) => (cur && cur.shiftTypeId === forId ? null : cur));
                },
              );
            }}>Save</button>
          </>
        )}
      </div>
    </>
  );
}
