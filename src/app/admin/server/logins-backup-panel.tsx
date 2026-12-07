"use client";

import { useRef, useState } from "react";
import { useTimeZone } from "@/app/time-zone-provider";
import { CONFIRM_WORD } from "@/lib/backup/reminder";
import { BASE_PATH } from "@/lib/base-path";
import { KeyFilePicker, BackupFilePicker } from "@/app/settings/key-file-picker";
import { backupKindOf, restoreGuide, HEAD_BYTES, type BackupKind } from "@/app/settings/restore-kind";

// Card #753 slice A: the logins backup on Admin › Server (moved from a schedule's Settings, card #612
// S2a r1 / S2c). Card #753 slice E1: it is the server backup, ONE file: every login, the sign-in rules,
// the companies' and schedules' names and addresses, this server's name, id and backup settings, AND every
// company's data (deleted ones included). Restoring one: check the file, then restore its sign-ins, one
// company or one schedule from it. Server administrators only (the routes refuse anyone else).
// Card #753 slice E2: also the whole server (a safety copy of the whole server first, kept on the server and
// listed here with "Put the server back"), "fill every rebuilt schedule", and moving a company in as a new company
// (from this server's file or another's).

const MIN_PASS = 12;
const BTN = "px-3 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 disabled:opacity-40 rounded text-white";
const BTN_DANGER = "px-3 py-1.5 text-xs bg-red-700 hover:bg-red-600 disabled:opacity-40 rounded text-white";
const INPUT = "bg-slate-800 border border-slate-600 rounded px-2 py-1 text-sm text-slate-100 disabled:opacity-50";

async function errorOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  return body?.error ?? `The server answered ${res.status}`;
}

type RestoreOut = { logins: number; linksSet: number; unlinked: number; skippedLinks: number; skippedCompanyAdmins?: number; safetyFile: string; renamed?: number; keptAddresses?: number; skippedAddresses?: number; skippedEntities?: number; erasedEntities?: number; reserved?: number; erasedInFileKeptHere?: number };

/** What a logins restore did, in words. */
export function loginsRestoreText(out: RestoreOut): string {
  return `Restored ${out.logins} logins; ${out.linksSet} schedule rows linked to theirs, ${out.unlinked} rows left without one${out.skippedLinks ? `, ${out.skippedLinks} links to rows that no longer exist skipped` : ""}${out.skippedCompanyAdmins ? `, ${out.skippedCompanyAdmins} company administrators of companies this server doesn't have skipped` : ""}${out.renamed ? `, ${out.renamed} company or schedule names and addresses brought back` : ""}${out.keptAddresses ? `, ${out.keptAddresses} kept their current address (another one uses the saved one here)` : ""}${out.skippedAddresses ? `, ${out.skippedAddresses} old addresses used here by another company or schedule skipped` : ""}${out.skippedEntities ? `, ${out.skippedEntities} companies or schedules this server doesn't have skipped (rebuild them further down this page, under Server maintenance)` : ""}${out.erasedEntities ? `, ${out.erasedEntities} erased on this server left as they are` : ""}${out.reserved ? `, ${out.reserved} erased companies' or schedules' addresses kept reserved` : ""}${out.erasedInFileKeptHere ? `, ${out.erasedInFileKeptHere} erased in the backup but still here kept` : ""}. What was here was saved on the server as "${out.safetyFile}". Everyone is signed out: taking you to sign in…`;
}

/** Card #753 E1: what checking a file answers (src/lib/backup/server-restore.ts, ServerFileSummary). */
type HereState = "active" | "deleted" | "erased" | "absent" | "busy";
export type FileSummary = {
  kind: "server" | "logins"; sameServer: boolean; server: { id: string; name: string } | null; createdAt?: string; signIns?: number;
  companies: { id: string; slug: string; name: string; deletedThen: boolean; here: HereState;
    schedules: { id: string; slug: string; name: string; deletedThen: boolean; here: HereState }[];
    notIncluded: { scheduleId: string; slug: string; name: string; status: string }[] }[];
};
type CompanyCheck = { erased: { id: string; slug: string; name: string; suggested: string }[]; replaced: string[]; broughtBack: string[]; left: { slug: string; name: string }[];
  deletedThen: { id: string; slug: string; name: string }[]; reAdded: string[]; updated: string[]; missing: { email: string | null; name: string; reason: string }[] };
export type RestoreOption = { value: string; label: string; disabled: boolean; why?: string };

const OTHER_SERVER = "this file is from another server";
const WHY: Record<HereState, string | undefined> = {
  active: undefined, deleted: undefined, erased: "erased on this server", absent: "not on this server: rebuild from this file first (Server maintenance)", busy: "being made or rebuilt here",
};

/** What a checked file can restore here, in order: the sign-ins, then each company and its schedules. A
 *  company is restored only while it is here and active; a schedule while it is here (deleted ones included:
 *  they stay deleted). Only a file of this server restores a company or a schedule. */
export function restoreOptions(f: FileSummary): RestoreOption[] {
  const out: RestoreOption[] = [{ value: "signins", label: "Sign-ins and server settings", disabled: false }];
  if (f.kind !== "server") return out;
  // Card #753 E2.
  const other = f.sameServer ? undefined : `${OTHER_SERVER}: set up a fresh install with it, or move its companies in`;
  out.unshift({ value: "server", label: "The whole server: every company, schedule and sign-in as in the file (what was made since moves to Deleted)", disabled: !!other, why: other });
  for (const c of f.companies) {
    const cWhy = !f.sameServer ? OTHER_SERVER
      : c.here === "deleted" ? "deleted here: bring it back from Deleted first, or restore its schedules one at a time" : WHY[c.here] ?? (c.here === "busy" ? "being imported here" : undefined);
    out.push({ value: `company:${c.id}`, label: `One company: ${c.name}${c.deletedThen ? " (deleted when the file was made)" : ""}`, disabled: !!cWhy, why: cWhy });
    for (const s of c.schedules) {
      const sWhy = !f.sameServer ? OTHER_SERVER : WHY[s.here];
      const notes = [s.deletedThen ? "deleted when the file was made" : null, s.here === "deleted" ? "deleted here: it stays deleted" : null].filter(Boolean);
      out.push({ value: `schedule:${s.id}`, label: `One schedule: ${c.name} › ${s.name}${notes.length ? ` (${notes.join("; ")})` : ""}`, disabled: !!sWhy, why: sWhy });
    }
  }
  out.push({ value: "fill", label: "Fill every rebuilt schedule from this file (schedules with no staff or shifts that were not restored here yet)", disabled: !!other, why: other });
  for (const c of f.companies) out.push({ value: `move:${c.id}`, label: `Move in as a new company: ${c.name}`, disabled: false });
  return out;
}

/** What a part's restore did, in words. */
/** Card #788: what to show when listing the safety copies fails. After a stopped run (runError), its message stays:
 *  the run may have ended every session, so a refused list (401) adds how to see the copies. */
export function copiesFailText(listStatus: number, listError: string, runError?: string): string {
  if (runError === undefined) return listError;
  return listStatus === 401 ? `${runError} Sign in again to see this server's safety copies here.` : runError;
}

export function serverRestoreText(out: Record<string, unknown>): string {
  if (out.part === "server") {
    const r = out as unknown as { safetyFile: string; replaced: string[]; made: string[]; movedToDeleted: { companies: string[]; schedules: string[] }; leftOut: { name: string; reason: string }[] };
    const moved = r.movedToDeleted.companies.length + r.movedToDeleted.schedules.length;
    return `Restored the whole server: ${r.replaced.length} schedules${r.made.length ? ` (${r.made.length} of them made again)` : ""}.${moved ? ` Made after the file and moved to Deleted: ${r.movedToDeleted.companies.length} companies, ${r.movedToDeleted.schedules.length} schedules.` : ""}${r.leftOut.length ? ` Left out: ${r.leftOut.map((x) => `${x.name} (${x.reason})`).join("; ")}.` : ""} The server as it was is saved as "${r.safetyFile}" (Safety copies, below): putting it back undoes this. Everyone is signed out: taking you to sign in…`;
  }
  if (out.part === "fill") {
    const r = out as unknown as { filled: string[]; skipped: { name: string; reason: string }[] };
    return `Filled ${r.filled.length} schedules from the file.${r.skipped.length ? ` Not filled: ${r.skipped.map((x) => `${x.name} (${x.reason})`).join("; ")}.` : ""}`;
  }
  if (out.part === "move") {
    const r = out as unknown as { slug: string; schedules: unknown[]; notLinked: unknown[]; reAdded: unknown[] };
    return `Moved the company in as a new company at "${r.slug}" with ${r.schedules.length} schedules${r.reAdded.length ? `; ${r.reAdded.length} people added` : ""}${r.notLinked.length ? `; ${r.notLinked.length} people not linked` : ""}. Its mail settings arrive switched off (the mail password stays with the server that made the file).`;
  }
  if (out.part === "company") {
    const r = out as unknown as CompanyCheck & { companyName: string; safetyFile: string };
    const later = r.deletedThen.length ? ` Deleted when the file was made, so not restored here: ${r.deletedThen.map((s) => s.name).join(", ")}. Restore each one's data with One schedule.` : "";
    return `Restored ${r.companyName}: ${[...r.replaced, ...r.broughtBack].join(", ") || "no schedule"}${r.reAdded.length ? `; ${r.reAdded.length} people added back` : ""}${r.updated.length ? `; ${r.updated.length} people's sign-in details restored` : ""}. What was there was saved on the server as "${r.safetyFile}" (the company's safety copies, under Restore this company): restoring it undoes this.${later}`;
  }
  if (out.part === "schedule") {
    const r = out as { safetyFile: string | null; deleted: boolean };
    return `Restored the schedule's data.${r.deleted ? " It stays in Deleted until you bring it back." : ""}${r.safetyFile ? ` What was there was saved on the server as "${r.safetyFile.split("/").pop()}" (that schedule's own backups): restoring it undoes this.` : ""} Its people were signed out.`;
  }
  return loginsRestoreText(out as unknown as RestoreOut);
}

export function LoginsBackupPanel({ onError }: { onError: (e: string | undefined) => void }) {
  const { zone } = useTimeZone();
  const [busy, setBusy] = useState<null | "logins" | "check" | "restore">(null);
  const [note, setNote] = useState<{ at: "download" | "restore"; text: string } | null>(null);
  const [pass, setPass] = useState("");
  const [pass2, setPass2] = useState("");
  const [lfile, setLfile] = useState<File | null>(null);
  const [lkey, setLkey] = useState<File | null>(null);
  const [lpass, setLpass] = useState("");
  const [lconfirm, setLconfirm] = useState("");
  const [lread, setLread] = useState<{ file: File; kind: BackupKind } | null>(null);
  const [summary, setSummary] = useState<{ file: File; s: FileSummary } | null>(null);
  const [choice, setChoice] = useState("");
  const [company, setCompany] = useState<{ id: string; c: CompanyCheck } | null>(null);
  const [erased, setErased] = useState<Record<string, { slug: string } | { leave: true }>>({});
  const lpicked = useRef<File | null>(null);

  const fail = (e: string) => { onError(e); setNote(null); };
  const lkind = lfile && lread && lread.file === lfile ? lread.kind : null;
  const lguide = restoreGuide(lkind, (iso) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: zone }));
  const checked = summary && summary.file === lfile ? summary.s : null;
  const options = checked ? restoreOptions(checked) : [];
  const companyId = choice.startsWith("company:") ? choice.slice(8) : null;
  const moveId = choice.startsWith("move:") ? choice.slice(5) : null;
  const [mname, setMname] = useState("");
  const [mslug, setMslug] = useState("");
  const [maccess, setMaccess] = useState(true);
  const [copies, setCopies] = useState<{ name: string; bytes: number; madeAt: string }[] | null>(null);
  const [back, setBack] = useState<{ name: string; pass: string; confirm: string } | null>(null);
  const companyReady = !companyId || (company?.id === companyId && company.c.erased.every((e) => erased[e.id]));

  async function download() {
    setBusy("logins"); onError(undefined); setNote(null);
    try {
      const res = await fetch("/api/backup/directory", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ passphrase: pass }) });
      if (!res.ok) return fail(await errorOf(res));
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "YoSched server.yosched-backup";
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url; a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setPass(""); setPass2("");
      setNote({ at: "download", text: `Saved as "${name}". Keep it somewhere safe, away from this server, and keep the passphrase separately: it holds every company's data, every password and every two-factor key.` });
    } finally { setBusy(null); }
  }

  function pickLogins(f: File | null) {
    lpicked.current = f;
    setLfile(f); setLread(null); setLconfirm(""); setSummary(null); setChoice(""); setCompany(null); setErased({});
    if (!f) return;
    f.slice(0, HEAD_BYTES).arrayBuffer()
      .then((b) => backupKindOf(new Uint8Array(b)), () => ({ kind: "unknown" }) as BackupKind)
      .then((k) => { if (lpicked.current === f) setLread({ file: f, kind: k }); });
  }

  function form(extra: Record<string, string>): FormData {
    const fd = new FormData();
    fd.set("file", lfile!);
    if (lguide.needsKey && lkey) fd.set("keyfile", lkey); // a manual backup never takes one
    fd.set("passphrase", lpass);
    for (const [k, v] of Object.entries(extra)) fd.set(k, v);
    return fd;
  }

  async function checkFile(forCompany?: string) {
    if (!lfile) return;
    const file = lfile;
    setBusy("check"); onError(undefined); setNote(null);
    try {
      const res = await fetch("/api/server/backup/check", { method: "POST", body: form(forCompany ? { companyId: forCompany } : {}) });
      if (!res.ok) return fail(await errorOf(res));
      const s = (await res.json()) as FileSummary & { company?: CompanyCheck };
      if (lpicked.current !== file) return; // another file was picked meanwhile
      setSummary({ file, s });
      if (forCompany && s.company) setCompany({ id: forCompany, c: s.company });
    } finally { setBusy(null); }
  }

  function choose(v: string) {
    setChoice(v); setLconfirm(""); setCompany(null); setErased({});
    if (v.startsWith("company:")) void checkFile(v.slice(8));
  }

  async function restore() {
    if (!lfile || !choice) return;
    setBusy("restore"); onError(undefined); setNote(null);
    try {
      const extra: Record<string, string> = { confirm: lconfirm };
      if (choice === "signins" || choice === "server" || choice === "fill") extra.part = choice;
      else if (moveId) { extra.part = "move"; extra.companyId = moveId; extra.name = mname; extra.slug = mslug; extra.withAccess = String(maccess); }
      else if (companyId) { extra.part = "company"; extra.companyId = companyId; extra.choices = JSON.stringify(erased); }
      else { extra.part = "schedule"; extra.scheduleId = choice.slice(9); }
      const res = await fetch("/api/server/backup/restore", { method: "POST", body: form(extra) });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string; safetyFile?: string } | null;
        const msg = body?.error ?? `The server answered ${res.status}`;
        fail(msg);
        if (body?.safetyFile) void loadCopies(msg); // a whole-server run stopped: its safety copy is listed below
        return;
      }
      const out = (await res.json()) as Record<string, unknown>;
      setNote({ at: "restore", text: serverRestoreText(out) });
      setLconfirm("");
      if (out.part === "signins" || out.part === "server") setTimeout(() => { window.location.href = `${BASE_PATH}/login`; }, 4000);
    } finally { setBusy(null); }
  }

  async function loadCopies(runError?: string) {
    const res = await fetch("/api/server/backup/safety");
    if (!res.ok) return fail(copiesFailText(res.status, await errorOf(res), runError));
    setCopies(((await res.json()) as { copies: { name: string; bytes: number; madeAt: string }[] }).copies);
  }

  async function putBack() {
    if (!back) return;
    setBusy("restore"); onError(undefined); setNote(null);
    try {
      const fd = new FormData();
      fd.set("safetyName", back.name); fd.set("passphrase", back.pass); fd.set("confirm", back.confirm);
      const res = await fetch("/api/server/backup/safety", { method: "POST", body: fd });
      if (!res.ok) { const m = await errorOf(res); fail(m); void loadCopies(m); return; }
      setNote({ at: "restore", text: serverRestoreText((await res.json()) as Record<string, unknown>) });
      setBack(null);
      setTimeout(() => { window.location.href = `${BASE_PATH}/login`; }, 4000);
    } finally { setBusy(null); }
  }

  const passOk = pass.length >= MIN_PASS && pass === pass2;
  const day = (iso?: string) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", hourCycle: "h23", timeZone: zone }) : "");
  return (
    <div className="space-y-6 text-sm text-slate-300">
      <div className="space-y-2">
        <h4 className="font-medium text-slate-200">Download the server backup</h4>
        <p className="text-xs text-slate-500">One file with everything on this server: every company&apos;s schedules and data (deleted ones included), every login (with its password and two-factor key), the sign-in rules, the companies&apos; and schedules&apos; names and addresses, and this server&apos;s name and backup settings. Keep it and its passphrase safe. Locked with a passphrase you choose now, of at least {MIN_PASS} characters; nobody, including YoSched, can recover a forgotten one.</p>
        <div className="flex flex-wrap gap-2">
          <label><span className="sr-only">Passphrase</span><input type="password" autoComplete="new-password" placeholder="Passphrase" aria-label="Passphrase" className={INPUT} value={pass} onChange={(e) => setPass(e.target.value)} disabled={busy !== null} /></label>
          <label><span className="sr-only">Passphrase again</span><input type="password" autoComplete="new-password" placeholder="Passphrase again" aria-label="Passphrase again" className={INPUT} value={pass2} onChange={(e) => setPass2(e.target.value)} disabled={busy !== null} /></label>
          <button type="button" className={BTN} disabled={busy !== null || !passOk} onClick={download}>{busy === "logins" ? "Preparing…" : "Download server backup"}</button>
        </div>
        {pass2 && pass !== pass2 && <p className="text-xs text-amber-400">The two passphrases differ.</p>}
        {note?.at === "download" && <p className="text-xs text-emerald-400">{note.text}</p>}
      </div>

      <div className="border-t border-slate-700 pt-4 space-y-2">
        <h4 className="font-medium text-slate-200">Restore from a server backup</h4>
        <p className="text-xs text-slate-500">Choose the file and check it; then restore the whole server, its sign-ins and server settings, one company or one schedule, fill the schedules a rebuild made, or move a company in as a new company. A copy of what that part replaces is saved on the server first, and restoring that copy undoes it. The whole server also makes the companies and schedules in the file that this server doesn&apos;t have.</p>
        <div className="flex flex-wrap items-center gap-2">
          Server backup file (a logins backup from an earlier YoSched works too):
          <BackupFilePicker file={lfile} onChange={pickLogins} disabled={busy !== null} />
        </div>
        <p className={`text-xs ${lkind?.kind === "unknown" ? "text-amber-400" : "text-slate-400"}`}>{lfile && !lkind ? "Reading the file…" : lguide.text}</p>
        {lguide.askPass && (
          <div className="flex flex-wrap items-center gap-2">
            {lguide.needsKey && (
              <div className="flex items-center gap-1 text-xs text-slate-400">Key file:
                <KeyFilePicker file={lkey} onChange={setLkey} disabled={busy !== null} />
              </div>
            )}
            <label><span className="sr-only">{lguide.passPlaceholder}</span><input type="password" autoComplete="off" placeholder={lguide.passPlaceholder} aria-label={lguide.passPlaceholder} className={`${INPUT} w-80 max-w-full`} value={lpass} onChange={(e) => { setLpass(e.target.value); setSummary(null); setChoice(""); }} disabled={busy !== null} /></label>
            <button type="button" className={BTN} disabled={busy !== null || !lfile || !lpass || (lguide.needsKey && !lkey)} onClick={() => checkFile()} data-check-server-file>{busy === "check" ? "Checking…" : "Check file"}</button>
          </div>
        )}
        {checked && (
          <div className="space-y-2" data-server-file-summary>
            <p className="text-xs text-slate-400">
              {checked.kind === "logins" ? "A logins backup" : "A server backup"}{checked.server ? ` of ${checked.server.name}${checked.sameServer ? " (this server)" : " (another server)"}` : ""}{checked.createdAt ? `, made ${day(checked.createdAt)}` : ""}{typeof checked.signIns === "number" ? `: ${checked.signIns} sign-ins` : ""}{checked.kind === "server" ? `, ${checked.companies.length} companies.` : "."}
            </p>
            {checked.companies.some((c) => c.notIncluded.length > 0) && (
              <p className="text-xs text-slate-500">No data in this file (it was being made, imported or rebuilt): {checked.companies.flatMap((c) => c.notIncluded.map((n) => `${c.name} › ${n.name}`)).join(", ")}.</p>
            )}
            <fieldset className="space-y-1">
              <legend className="text-xs text-slate-400">What to restore:</legend>
              {options.map((o) => (
                <label key={o.value} className={`flex items-start gap-2 text-xs ${o.disabled ? "text-slate-500" : ""}`}>
                  <input type="radio" name="server-file-part" value={o.value} checked={choice === o.value} disabled={busy !== null || o.disabled} onChange={() => choose(o.value)} />
                  <span>{o.label}{o.why ? ` — ${o.why}` : ""}</span>
                </label>
              ))}
            </fieldset>
            {companyId && company?.id === companyId && (
              <div className="space-y-1 text-xs text-slate-400" data-company-part>
                <p>Replaced: {[...company.c.replaced, ...company.c.broughtBack].join(", ") || "none"}.{company.c.left.length ? ` Made since the file and left as they are: ${company.c.left.map((l) => l.name).join(", ")}.` : ""}{company.c.deletedThen.length ? ` Deleted when the file was made (restore each with One schedule): ${company.c.deletedThen.map((d) => d.name).join(", ")}.` : ""}</p>
                {company.c.erased.map((e) => {
                  const c = erased[e.id];
                  return (
                    <div key={e.id} className="flex flex-wrap items-center gap-2">
                      {e.name} was erased here. Make it again at
                      <input className={`${INPUT} w-48`} aria-label={`New address for ${e.name}`} value={c && "slug" in c ? c.slug : ""} placeholder={e.suggested} disabled={busy !== null} onChange={(ev) => setErased({ ...erased, [e.id]: { slug: ev.target.value.trim() } })} />
                      <label className="flex items-center gap-1"><input type="checkbox" checked={!!c && "leave" in c} disabled={busy !== null} onChange={(ev) => { const next = { ...erased }; if (ev.target.checked) next[e.id] = { leave: true }; else delete next[e.id]; setErased(next); }} />leave it out</label>
                    </div>
                  );
                })}
              </div>
            )}
            {moveId && (
              <div className="flex flex-wrap items-center gap-2 text-xs" data-move-part>
                New company name <input className={`${INPUT} w-48`} aria-label="New company name" value={mname} onChange={(e) => setMname(e.target.value)} disabled={busy !== null} />
                address <input className={`${INPUT} w-40`} aria-label="New company address" value={mslug} onChange={(e) => setMslug(e.target.value)} disabled={busy !== null} />
                <label className="flex items-center gap-1"><input type="checkbox" checked={maccess} onChange={(e) => setMaccess(e.target.checked)} disabled={busy !== null} />give its people access (matched by email; missing ones added)</label>
              </div>
            )}
            {choice && (
              <label className="flex flex-wrap items-center gap-2">
                Type {CONFIRM_WORD} to {choice === "signins" ? "replace every login (everyone is signed out)" : choice === "server" ? "replace the whole server (everyone is signed out)" : choice === "fill" ? "fill the rebuilt schedules" : moveId ? "make the new company" : companyId ? "replace this company" : "replace this schedule's data"}:
                <input className={`${INPUT} w-28`} value={lconfirm} onChange={(e) => setLconfirm(e.target.value)} disabled={busy !== null} />
                <button type="button" className={BTN_DANGER} disabled={busy !== null || lconfirm !== CONFIRM_WORD || !companyReady || (!!moveId && (!mname.trim() || !mslug.trim()))} onClick={restore}>{busy === "restore" ? "Restoring…" : "Restore"}</button>
              </label>
            )}
          </div>
        )}
        {note?.at === "restore" && <p className="text-xs text-emerald-400">{note.text}</p>}
      </div>

      <div className="border-t border-slate-700 pt-4 space-y-2" data-server-safety>
        <h4 className="font-medium text-slate-200">Safety copies of the whole server</h4>
        <p className="text-xs text-slate-500">Restoring the whole server first saves the server as it was, here on the server, locked with the passphrase of the file you restored. Putting one back undoes that restore (it saves the server as it is first, too). What was made after the copy moves to Deleted.</p>
        <button type="button" className={BTN} disabled={busy !== null} onClick={() => void loadCopies()}>{copies ? "Refresh" : "Show safety copies"}</button>
        {copies && copies.length === 0 && <p className="text-xs text-slate-500">None yet.</p>}
        {copies && copies.map((c) => (
          <div key={c.name} className="flex flex-wrap items-center gap-2 text-xs">
            <span>{day(c.madeAt)} ({Math.max(1, Math.round(c.bytes / 1024))} KB)</span>
            {back?.name === c.name ? (
              <>
                <input type="password" autoComplete="off" placeholder="Its passphrase" aria-label="Its passphrase" className={INPUT} value={back.pass} onChange={(e) => setBack({ ...back, pass: e.target.value })} disabled={busy !== null} />
                Type {CONFIRM_WORD}: <input className={`${INPUT} w-28`} value={back.confirm} onChange={(e) => setBack({ ...back, confirm: e.target.value })} disabled={busy !== null} />
                <button type="button" className={BTN_DANGER} disabled={busy !== null || !back.pass || back.confirm !== CONFIRM_WORD} onClick={putBack}>{busy === "restore" ? "Putting back…" : "Put the server back to this"}</button>
              </>
            ) : <button type="button" className={BTN} disabled={busy !== null} onClick={() => setBack({ name: c.name, pass: "", confirm: "" })}>Put the server back to this…</button>}
          </div>
        ))}
      </div>
    </div>
  );
}
