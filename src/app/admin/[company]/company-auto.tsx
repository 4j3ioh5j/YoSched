"use client";

import { useEffect, useRef, useState } from "react";
import { BASE_PATH } from "@/lib/base-path";
import { zoneChoices, zoneLabel } from "@/lib/time-zone";
import type { CompanyAutoView } from "@/lib/backup/company-auto";
import { lockSentence } from "@/app/settings/auto-backup-section";
import { buttonClass } from "@/components/ui/button";
import { formatWhen } from "../deleting";
import { fetchBackupList, formatBytes, type SavedBackupsLoad } from "../saved-backups";
import { Section } from "../parts";

// Card #796 S4b: the company's own automatic backup, on the company page (its administrators and the server
// administrators; the routes decide again). One file a day for the whole company, in its own folder on the server:
// its schedules, and who its people are (names and email addresses only, decision #117). Its administrators switch it
// on and choose the time and how many to keep; only a server administrator switches it off (decision #116).

const BTN = "px-3 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 disabled:opacity-40 rounded text-white";
const BTN_QUIET = "px-3 py-1.5 text-xs bg-slate-700 hover:bg-slate-600 disabled:opacity-40 rounded text-white";
const INPUT = "bg-slate-800 border border-slate-600 rounded px-2 py-1 text-sm text-slate-100 disabled:opacity-50";

/** The form as typed: a blank time and the "" zone mean the server's. */
export type CompanyAutoForm = { autoTime: string; timeZone: string; keepDaily: string; keepWeekly: string; keepMonthly: string };
const formOf = (v: CompanyAutoView): CompanyAutoForm => ({
  autoTime: v.autoTime ?? "", timeZone: v.timeZone ?? "", keepDaily: String(v.keepDaily), keepWeekly: String(v.keepWeekly), keepMonthly: String(v.keepMonthly),
});
const sameForm = (a: CompanyAutoForm, b: CompanyAutoForm) => (Object.keys(a) as (keyof CompanyAutoForm)[]).every((k) => a[k] === b[k]);

/** Review #5322: the form after a new view is read. An unsaved change stays while the saved settings it was made from
 *  are unchanged (a reread after the company's key changed, or after switching on or off, even with a new version);
 *  settings saved elsewhere replace it, as the draft was made from the old ones. */
export function formAfterRead(form: CompanyAutoForm | null, prev: CompanyAutoView | null, next: CompanyAutoView): CompanyAutoForm {
  if (!form || !prev) return formOf(next);
  return sameForm(formOf(prev), formOf(next)) ? form : formOf(next);
}

/** What Save sends: the time and zone (null = the server's), the keep counts, and the version the page showed. */
export function companyAutoBody(f: CompanyAutoForm, versionAtLoad: string | null) {
  return {
    autoTime: f.autoTime.trim() || null, timeZone: f.timeZone || null,
    keepDaily: Number(f.keepDaily), keepWeekly: Number(f.keepWeekly), keepMonthly: Number(f.keepMonthly), versionAtLoad,
  };
}

/** Whether it is on, and when it runs, in plain words. */
export function companyAutoSentence(v: CompanyAutoView, now = new Date()): string {
  if (!v.enabled) return "Automatic backups of the company are off.";
  const whose = v.autoTime === null && v.timeZone === null ? ", the server's time" : v.timeZone === null ? ", in the server's time zone" : "";
  return `Automatic backups of the company are on: every day at ${v.effectiveTime} ${zoneLabel(now, v.zone)}${whose}.`;
}

export const companyFileHref = (companyId: string, name: string) =>
  `${BASE_PATH}/api/dir/companies/backup-auto/file?companyId=${encodeURIComponent(companyId)}&name=${encodeURIComponent(name)}`;

export function fetchCompanyBackups(companyId: string, fetchFn: (url: string, init?: RequestInit) => Promise<Response>): Promise<SavedBackupsLoad> {
  return fetchBackupList(`${BASE_PATH}/api/dir/companies/backup-auto/files?companyId=${encodeURIComponent(companyId)}`, fetchFn);
}

async function errorOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  return typeof body?.error === "string" ? body.error : `The server answered ${res.status}`;
}

const UNREADABLE = "The server's answer couldn't be read. Reload the page.";
const isView = (x: unknown): x is CompanyAutoView => {
  const v = x as CompanyAutoView | null;
  return !!v && typeof v === "object" && typeof v.enabled === "boolean" && typeof v.effectiveTime === "string" && typeof v.zone === "string"
    && typeof v.canSwitchOff === "boolean" && !!v.lockedTo && typeof v.lockedTo === "object";
};

/** Review #5317: one answer holding the view, or why there is none: unreachable, refused (with its status), or a
 *  broken or cut-off body. Never a throw, so the section never hangs on "Loading…". */
export async function viewAnswer(res: Response | null): Promise<{ view: CompanyAutoView } | { error: string; status?: number }> {
  if (!res) return { error: "The server couldn't be reached. Try again." };
  if (!res.ok) return { error: await errorOf(res), status: res.status };
  const v = await res.json().catch(() => null);
  return isView(v) ? { view: v } : { error: UNREADABLE };
}

const lastLine = (v: CompanyAutoView) =>
  `Last automatic backup: ${v.lastSuccessAt ? formatWhen(v.lastSuccessAt, v.zone) : "never"}`
  + (v.lastError && v.lastAttemptAt ? `; last try ${formatWhen(v.lastAttemptAt, v.zone)} failed: ${v.lastError}` : "") + ".";

/** `initial` only for a test's render; the page reads the view itself, and again when `refresh` changes (the
 *  company's key changed in the section above: review #5317). */
export function CompanyAutoSection({ companyId, refresh = 0, initial }: { companyId: string; refresh?: number; initial?: { view: CompanyAutoView; files: SavedBackupsLoad | null } }) {
  const api = `${BASE_PATH}/api/dir/companies/backup-auto?companyId=${encodeURIComponent(companyId)}`;
  const [view, setView] = useState<CompanyAutoView | null>(initial?.view ?? null);
  const [form, setForm] = useState<CompanyAutoForm | null>(initial ? formOf(initial.view) : null);
  const [files, setFiles] = useState<SavedBackupsLoad | null>(initial?.files ?? null);
  const [busy, setBusy] = useState<null | "toggle" | "save">(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const alive = useRef(true);
  const seq = useRef(0); // only the newest read's answer is shown

  /** One read of the view and the files: the answers, or why there are none (never a throw). */
  async function read(): Promise<{ view: CompanyAutoView; files: SavedBackupsLoad } | { error: string }> {
    const [res, list] = await Promise.all([
      fetch(api, { cache: "no-store" }).catch(() => null),
      fetchCompanyBackups(companyId, (u, i) => fetch(u, i)),
    ]);
    const a = await viewAnswer(res);
    return "view" in a ? { view: a.view, files: list } : { error: a.error };
  }
  const viewNow = useRef<CompanyAutoView | null>(initial?.view ?? null); // the view the form was last fitted to
  /** keep: an unsaved change may stay (formAfterRead); false only for Save's own answer, which holds what was saved. */
  const shown = (v: CompanyAutoView, keep = true) => {
    const prev = viewNow.current;
    viewNow.current = v;
    setView(v);
    setForm((f) => (keep ? formAfterRead(f, prev, v) : formAfterRead(null, null, v)));
  };
  const show = (mine: number) => (r: Awaited<ReturnType<typeof read>>) => {
    if (!alive.current || mine !== seq.current) return;
    if ("view" in r) { shown(r.view); setFiles(r.files); } else setError(r.error);
  };
  async function reload() { const mine = ++seq.current; show(mine)(await read()); }
  useEffect(() => {
    alive.current = true;
    const mine = ++seq.current;
    read().then(show(mine));
    return () => { alive.current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId, refresh]);

  /** A change's answer is the new view (or a refusal); a 409 means the page was out of date, so it is read again. */
  async function put(body: unknown, kind: "toggle" | "save", done: string, keep = true) {
    setBusy(kind); setError(null); setNote(null);
    try {
      const res = await fetch(api, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
      const a = await viewAnswer(res);
      if (!alive.current) return;
      if ("error" in a) { setError(a.error); if (a.status === 409) await reload(); return; }
      seq.current++;
      shown(a.view, keep);
      setNote(done);
    } finally { if (alive.current) setBusy(null); }
  }

  const field = (k: "keepDaily" | "keepWeekly" | "keepMonthly", label: string) => (
    <label className="flex items-center gap-2">
      <input className={`${INPUT} w-14`} inputMode="numeric" value={form![k]} onChange={(e) => setForm({ ...form!, [k]: e.target.value })} disabled={busy !== null} />
      {label}
    </label>
  );

  return (
    <Section title="Automatic backup" data-company-auto=""
      help="Once a day YoSched saves one file for the whole company into its own folder on this server: its schedules, and who its people are (names and email addresses only; never passwords, two-factor keys or the mail password). Each schedule's own automatic backup runs as well.">
      {!view || !form ? (error ? <p className="text-sm text-red-400" role="alert">{error}</p> : <p className="text-sm text-slate-500">Loading…</p>) : (
        <div className="space-y-4 rounded-lg border border-slate-700 p-4 text-sm text-slate-300">
          {view.health && <p className="text-amber-400">{view.health}.</p>}
          {view.folderError && <p className="text-amber-400">{view.folderError}.</p>}
          <div className="space-y-1">
            <p data-company-auto-sentence="">{companyAutoSentence(view)}</p>
            <p>{lastLine(view)}</p>
            <p data-locked-to="">{lockSentence(view.lockedTo, view.zone)}</p>
            <p className="text-xs text-slate-500">To put a file back, use Restore company below, with either key file. Copy these files to another computer or drive regularly, so a broken server doesn&apos;t take them with it.</p>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {view.enabled
                ? (view.canSwitchOff
                    ? <button type="button" className={BTN_QUIET} disabled={busy !== null} onClick={() => void put({ enabled: false }, "toggle", "Automatic backups of the company are off. Its files stay in the folder.")}>Switch off</button>
                    : <span className="text-xs text-slate-500">Only a server administrator can switch them off.</span>)
                : <button type="button" className={BTN} disabled={busy !== null} onClick={() => void put({ enabled: true }, "toggle", "Automatic backups of the company are on.")}>Switch on</button>}
            </div>
          </div>
          {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
          {note && <p className="text-sm text-emerald-400" role="status">{note}</p>}

          <div className="space-y-2">
            <h5 className="font-medium text-slate-200">When, and how many to keep</h5>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <label className="flex items-center gap-2">Every day at
                <input aria-label="Time" className={`${INPUT} w-20`} placeholder={view.autoTime === null ? view.effectiveTime : "01:00"} value={form.autoTime}
                  onChange={(e) => setForm({ ...form, autoTime: e.target.value })} disabled={busy !== null} />
              </label>
              <select aria-label="Time zone" className={INPUT} value={form.timeZone} onChange={(e) => setForm({ ...form, timeZone: e.target.value })} disabled={busy !== null}>
                <option value="">{view.timeZone === null ? `The server's time zone (${view.zone})` : "The server's time zone"}</option>
                {[...new Set([...(form.timeZone ? [form.timeZone] : []), ...zoneChoices()])].map((z) => <option key={z} value={z}>{z}</option>)}
              </select>
            </div>
            <p className="text-xs text-slate-500">24-hour clock. Leave the time blank for the server&apos;s time.</p>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {field("keepDaily", "daily")}
              {field("keepWeekly", "weekly")}
              {field("keepMonthly", "monthly")}
            </div>
            <p className="text-xs text-slate-500">The newest file is always kept.</p>
            <button type="button" className={BTN} disabled={busy !== null || sameForm(form, formOf(view))}
              onClick={() => void put(companyAutoBody(form, view.version), "save", "Saved.", false)}>{busy === "save" ? "Saving…" : "Save"}</button>
          </div>

          <div className="space-y-2" data-company-auto-files="">
            <h5 className="font-medium text-slate-200">Saved files</h5>
            {files === null && <p className="text-slate-500">Reading the saved backups…</p>}
            {files && !files.ok && <p className="text-red-400" role="alert">{files.error}</p>}
            {files?.ok && files.files.length === 0 && <p>No automatic backups of the company on this server yet.</p>}
            {files?.ok && files.files.length > 0 && (
              <ul className="divide-y divide-slate-700 rounded-lg border border-slate-700">
                {files.files.map((f) => (
                  <li key={f.name} className="flex flex-wrap items-center justify-between gap-4 px-4 py-3" data-backup-file={f.name}>
                    <span>
                      <span className="block text-slate-200">{formatWhen(f.modifiedAt, view.zone)} · {formatBytes(f.bytes)}</span>
                      <span className="block break-all text-slate-500">{f.name}</span>
                    </span>
                    <a href={companyFileHref(companyId, f.name)} download="" className={buttonClass("secondary", "small")}>Download</a>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </Section>
  );
}
