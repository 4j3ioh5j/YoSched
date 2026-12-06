"use client";

import { useTimeZone } from "@/app/time-zone-provider";
import { formatClock, wallClock } from "@/lib/time-zone";
import { useEffect, useRef, useState } from "react";
import { CONFIRM_WORD } from "@/lib/backup/reminder";
import { AutoBackupSection } from "./auto-backup-section";
import { KeyFilePicker, BackupFilePicker } from "./key-file-picker";
import { backupKindOf, restoreGuide, HEAD_BYTES, type BackupKind } from "./restore-kind";
import { BASE_PATH } from "@/lib/base-path";

// Card #314: Settings › Backup and Restore. Shown only to logins holding
// "Back Up and Restore All Data".

const MIN_PASS = 12;
const BTN = "px-3 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 disabled:opacity-40 rounded text-white";
const BTN_DANGER = "px-3 py-1.5 text-xs bg-red-700 hover:bg-red-600 disabled:opacity-40 rounded text-white";
const INPUT = "bg-slate-800 border border-slate-600 rounded px-2 py-1 text-sm text-slate-100 disabled:opacity-50";

type Status = { lastBackupAt: string | null; reminderDays: number; due: boolean; isServerAdmin?: boolean };
type Summary = { createdAt: string; appVersion: string; counts: Record<string, number> };

// Card #320: in the Settings time zone, with its label. Card #334: "today" / "N days ago"
// counts calendar days in that zone (yesterday 19:21 is 1 day ago, even under 24 hours).
export function lastBackupLabel(iso: string | null, zone: string, now: Date = new Date()): string {
  if (!iso) return "never";
  const d = new Date(iso);
  const dayNo = (t: Date) => {
    const w = wallClock(t, zone);
    return Date.UTC(w.year, w.month - 1, w.day) / 86_400_000;
  };
  const days = Math.max(0, dayNo(now) - dayNo(d));
  const stamp = `${d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: zone })} ${formatClock(d, zone)}`;
  return `${stamp} (${days === 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`})`;
}

async function errorOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  return body?.error ?? `The server answered ${res.status}`;
}

export function BackupPanel({ onError }: { onError: (e: string | undefined) => void }) {
  const { zone } = useTimeZone();
  const [status, setStatus] = useState<Status | null>(null);
  const [days, setDays] = useState("");
  const [pass, setPass] = useState("");
  const [pass2, setPass2] = useState("");
  const [busy, setBusy] = useState<null | "download" | "logins" | "check" | "restore" | "days" | "loginsRestore">(null);
  const [note, setNote] = useState<{ at: "download" | "restore" | "loginsRestore"; text: string } | null>(null);
  // Card #612 S2c: restoring the logins backup (server administrators only).
  const [lfile, setLfile] = useState<File | null>(null);
  const [lkey, setLkey] = useState<File | null>(null);
  const [lpass, setLpass] = useState("");
  const [lconfirm, setLconfirm] = useState("");
  const [lread, setLread] = useState<{ file: File; kind: BackupKind } | null>(null);
  const lpicked = useRef<File | null>(null);
  const [file, setFile] = useState<File | null>(null);
  // Card #335: what the chosen file needs; bound to that file, so a late read of an earlier pick is ignored.
  const [read, setRead] = useState<{ file: File; kind: BackupKind } | null>(null);
  const picked = useRef<File | null>(null);
  const [keyFile, setKeyFile] = useState<File | null>(null); // card #315: automatic backups need their key file
  const [rpass, setRpass] = useState("");
  const [summary, setSummary] = useState<Summary | null>(null);
  const [confirm, setConfirm] = useState("");

  const load = async () => {
    const res = await fetch("/api/backup/status", { cache: "no-store" });
    if (!res.ok) { onError(await errorOf(res)); return; }
    const s = (await res.json()) as Status & { allowed: boolean };
    if (s.allowed) { setStatus(s); setDays(String(s.reminderDays)); }
  };
  useEffect(() => {
    let alive = true;
    fetch("/api/backup/status", { cache: "no-store" })
      .then(async (res) => (res.ok ? ((await res.json()) as Status & { allowed: boolean }) : Promise.reject(await errorOf(res))))
      .then((s) => { if (alive && s.allowed) { setStatus(s); setDays(String(s.reminderDays)); } })
      .catch((e: unknown) => { if (alive) onError(typeof e === "string" ? e : "Could not reach the server"); });
    return () => { alive = false; };
  }, [onError]);

  const fail = (e: string) => { onError(e); setNote(null); };
  const kind = file && read && read.file === file ? read.kind : null;
  const guide = restoreGuide(kind, (iso) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: zone }));
  const lkind = lfile && lread && lread.file === lfile ? lread.kind : null;
  const lguide = restoreGuide(lkind, (iso) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: zone }));

  // Card #612 S2a r1: the logins backup (every login's sign-in details; server administrators
  // only) downloads the same way, to its own file. A schedule's backup holds no sign-in details.
  async function download(what: "download" | "logins" = "download") {
    setBusy(what); onError(undefined); setNote(null);
    try {
      const res = await fetch(what === "logins" ? "/api/backup/directory" : "/api/backup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ passphrase: pass }) });
      if (!res.ok) return fail(await errorOf(res));
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "YoSched backup.yosched-backup";
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url; a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setPass(""); setPass2("");
      setNote({ at: "download", text: `Saved as "${name}". Keep it somewhere safe, away from this server, and keep the passphrase separately.` });
      await load();
    } finally { setBusy(null); }
  }

  function pickBackup(f: File | null) {
    picked.current = f;
    setFile(f); setSummary(null); setRead(null);
    if (!f) return;
    f.slice(0, HEAD_BYTES).arrayBuffer()
      .then((b) => backupKindOf(new Uint8Array(b)), () => ({ kind: "unknown" }) as BackupKind)
      .then((kind) => { if (picked.current === f) setRead({ file: f, kind }); });
  }

  function form(): FormData {
    const fd = new FormData();
    if (file) fd.set("file", file);
    if (guide.needsKey && keyFile) fd.set("keyfile", keyFile); // a manual backup never takes one
    fd.set("passphrase", rpass);
    return fd;
  }

  async function check() {
    setBusy("check"); onError(undefined); setNote(null); setSummary(null);
    try {
      const res = await fetch("/api/backup/check", { method: "POST", body: form() });
      if (!res.ok) return fail(await errorOf(res));
      setSummary((await res.json()) as Summary);
    } finally { setBusy(null); }
  }

  async function restore() {
    setBusy("restore"); onError(undefined); setNote(null);
    try {
      const fd = form();
      fd.set("confirm", confirm);
      const res = await fetch("/api/backup/restore", { method: "POST", body: fd });
      if (!res.ok) return fail(await errorOf(res));
      const out = (await res.json()) as { safetyFile: string | null };
      setNote({ at: "restore", text: `Restored. The data it replaced was saved on the server as "${out.safetyFile}". Reloading…` });
      setTimeout(() => window.location.reload(), 2500);
    } finally { setBusy(null); }
  }

  function pickLogins(f: File | null) {
    lpicked.current = f;
    setLfile(f); setLread(null); setLconfirm("");
    if (!f) return;
    f.slice(0, HEAD_BYTES).arrayBuffer()
      .then((b) => backupKindOf(new Uint8Array(b)), () => ({ kind: "unknown" }) as BackupKind)
      .then((k) => { if (lpicked.current === f) setLread({ file: f, kind: k }); });
  }

  async function restoreLogins() {
    if (!lfile) return;
    setBusy("loginsRestore"); onError(undefined); setNote(null);
    try {
      const fd = new FormData();
      fd.set("file", lfile);
      if (lguide.needsKey && lkey) fd.set("keyfile", lkey); // a manual backup never takes one
      fd.set("passphrase", lpass);
      fd.set("confirm", lconfirm);
      const res = await fetch("/api/backup/directory/restore", { method: "POST", body: fd });
      if (!res.ok) return fail(await errorOf(res));
      const out = (await res.json()) as { logins: number; linksSet: number; unlinked: number; skippedLinks: number; skippedCompanyAdmins?: number; safetyFile: string; renamed?: number; keptAddresses?: number; skippedAddresses?: number; skippedEntities?: number; erasedEntities?: number; reserved?: number; erasedInFileKeptHere?: number };
      setNote({
        at: "loginsRestore",
        text: `Restored ${out.logins} logins; ${out.linksSet} schedule rows linked to theirs, ${out.unlinked} rows left without one${out.skippedLinks ? `, ${out.skippedLinks} links to rows that no longer exist skipped` : ""}${out.skippedCompanyAdmins ? `, ${out.skippedCompanyAdmins} company administrators of companies this server doesn't have skipped` : ""}${out.renamed ? `, ${out.renamed} company or schedule names and addresses brought back` : ""}${out.keptAddresses ? `, ${out.keptAddresses} kept their current address (another one uses the saved one here)` : ""}${out.skippedAddresses ? `, ${out.skippedAddresses} old addresses used here by another company or schedule skipped` : ""}${out.skippedEntities ? `, ${out.skippedEntities} companies or schedules this server doesn't have skipped (a server administrator can rebuild them on the Server maintenance page under Admin)` : ""}${out.erasedEntities ? `, ${out.erasedEntities} erased on this server left as they are` : ""}${out.reserved ? `, ${out.reserved} erased companies' or schedules' addresses kept reserved` : ""}${out.erasedInFileKeptHere ? `, ${out.erasedInFileKeptHere} erased in the backup but still here kept` : ""}. What was here was saved on the server as "${out.safetyFile}". Everyone is signed out: taking you to sign in…`,
      });
      setTimeout(() => { window.location.href = `${BASE_PATH}/login`; }, 4000);
    } finally { setBusy(null); }
  }

  async function saveDays() {
    setBusy("days"); onError(undefined);
    try {
      const res = await fetch("/api/backup/status", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ reminderDays: Number(days) }) });
      if (!res.ok) return fail(await errorOf(res));
      await load();
    } finally { setBusy(null); }
  }

  if (!status) return <p className="text-sm text-slate-500">Loading…</p>;
  const passOk = pass.length >= MIN_PASS && pass === pass2;
  const total = summary ? Object.values(summary.counts).reduce((a, b) => a + b, 0) : 0;

  return (
    <div className="space-y-6 text-sm text-slate-300">
      <div>
        <p>Last backup (manual or automatic): <span className={status.due ? "text-amber-400" : "text-slate-200"}>{lastBackupLabel(status.lastBackupAt, zone)}</span></p>
        <label className="mt-2 flex items-center gap-2">
          Remind me after
          <input className={`${INPUT} w-16`} inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} disabled={busy !== null} />
          days without a backup (0 = never)
          <button type="button" className={BTN} disabled={busy !== null || days === String(status.reminderDays)} onClick={saveDays}>Save</button>
        </label>
      </div>

      <div className="space-y-2">
        <h4 className="font-medium text-slate-200">Manual backup</h4>
        <p className="text-xs text-slate-500">Download a backup file to this computer, locked with a passphrase you choose now, of at least {MIN_PASS} characters. Only that passphrase opens it: no key file is involved. Without it the file can&apos;t be restored, and nobody, including YoSched, can recover a forgotten one.</p>
        <div className="flex flex-wrap gap-2">
          <input type="password" autoComplete="new-password" placeholder="Passphrase" className={INPUT} value={pass} onChange={(e) => setPass(e.target.value)} disabled={busy !== null} />
          <input type="password" autoComplete="new-password" placeholder="Passphrase again" className={INPUT} value={pass2} onChange={(e) => setPass2(e.target.value)} disabled={busy !== null} />
          <button type="button" className={BTN} disabled={busy !== null || !passOk} onClick={() => download()}>{busy === "download" ? "Preparing…" : "Download backup"}</button>
          {status?.isServerAdmin && (
            <button type="button" className={BTN} disabled={busy !== null || !passOk} onClick={() => download("logins")}>{busy === "logins" ? "Preparing…" : "Download logins backup"}</button>
          )}
        </div>
        <p className="text-xs text-slate-500">A schedule&apos;s backup holds no passwords or two-factor keys. Those are in the logins backup, which only a server administrator can download. To rebuild a server, restore the logins backup first, then each schedule&apos;s backup.</p>
        {pass2 && pass !== pass2 && <p className="text-xs text-amber-400">The two passphrases differ.</p>}
        {note?.at === "download" && <p className="text-xs text-emerald-400">{note.text}</p>}
      </div>

      <div className="border-t border-slate-700 pt-4">
        <AutoBackupSection onError={onError} />
      </div>

      <div className="border-t border-slate-700 pt-4 space-y-2">
        <h4 className="font-medium text-slate-200">Restore from a backup</h4>
        <p className="text-xs text-slate-500">Works for both kinds: a manual backup you downloaded, or an automatic one copied from the server&apos;s backup folder. This replaces this schedule&apos;s data and settings with the file&apos;s contents. Sign-ins and other schedules stay as they are: sign-ins come back from a logins backup, and each other schedule from its own backup. The server&apos;s security settings stay too, except that a backup made by an older YoSched can make them stricter (two-factor required, a shorter trusted-device period), never looser. Everyone signed in to this schedule is signed out. What is here now is saved on the server first.</p>
        <div className="flex flex-wrap items-center gap-2">
          Backup file:
          <BackupFilePicker file={file} onChange={pickBackup} disabled={busy !== null} />
        </div>
        <p className={`text-xs ${kind?.kind === "unknown" ? "text-amber-400" : "text-slate-400"}`}>{file && !kind ? "Reading the file…" : guide.text}</p>
        {guide.askPass && (
          <div className="flex flex-wrap gap-2 items-center">
            {guide.needsKey && (
              <div className="flex items-center gap-1 text-xs text-slate-400">Key file:
                <KeyFilePicker file={keyFile} onChange={(f) => { setKeyFile(f); setSummary(null); }} disabled={busy !== null} />
              </div>
            )}
            <input type="password" autoComplete="off" placeholder={guide.passPlaceholder} aria-label={guide.passPlaceholder} className={`${INPUT} w-80 max-w-full`} value={rpass} onChange={(e) => { setRpass(e.target.value); setSummary(null); }} disabled={busy !== null} />
            <button type="button" className={BTN} disabled={busy !== null || !file || !rpass || (guide.needsKey && !keyFile)} onClick={check}>{busy === "check" ? "Checking…" : "Check file"}</button>
          </div>
        )}
        {summary && (
          <div className="rounded border border-slate-700 p-3 space-y-2">
            <p>Backup made {lastBackupLabel(summary.createdAt, zone)}{summary.appVersion ? ` by YoSched ${summary.appVersion}` : ""}: {total.toLocaleString()} records, including {summary.counts.staff ?? 0} staff, {summary.counts.users ?? 0} logins and {(summary.counts.assignments ?? 0).toLocaleString()} schedule cells.</p>
            <label className="flex flex-wrap items-center gap-2">
              Type {CONFIRM_WORD} to replace this schedule&apos;s data:
              <input className={`${INPUT} w-28`} value={confirm} onChange={(e) => setConfirm(e.target.value)} disabled={busy !== null} />
              <button type="button" className={BTN_DANGER} disabled={busy !== null || confirm !== CONFIRM_WORD} onClick={restore}>{busy === "restore" ? "Restoring…" : "Restore"}</button>
            </label>
          </div>
        )}
        {note?.at === "restore" && <p className="text-xs text-emerald-400">{note.text}</p>}
      </div>

      {status.isServerAdmin && (
        <div className="border-t border-slate-700 pt-4 space-y-2">
          <h4 className="font-medium text-slate-200">Restore a logins backup</h4>
          <p className="text-xs text-slate-500">Sign-ins, and which schedule rows they belong to, return to the file&apos;s state. Anyone added or changed since loses it; their schedule rows and history stay. Companies and schedules this server has take back the names and addresses saved in the file; every address they ever had keeps forwarding. Companies and schedules in the file that this server doesn&apos;t have are not made here: a server administrator can rebuild them on the Server maintenance page under Admin.</p>
          <p className="text-xs text-slate-500">Everyone is signed out, you included. A copy of the current state is saved on the server first, and restoring that copy undoes this.</p>
          <div className="flex flex-wrap items-center gap-2">
            Logins backup file:
            <BackupFilePicker file={lfile} onChange={pickLogins} disabled={busy !== null} />
          </div>
          <p className={`text-xs ${lkind?.kind === "unknown" ? "text-amber-400" : "text-slate-400"}`}>{lfile && !lkind ? "Reading the file…" : lguide.text}</p>
          {lguide.askPass && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                {lguide.needsKey && (
                  <div className="flex items-center gap-1 text-xs text-slate-400">Key file:
                    <KeyFilePicker file={lkey} onChange={setLkey} disabled={busy !== null} />
                  </div>
                )}
                <input type="password" autoComplete="off" placeholder={lguide.passPlaceholder} aria-label={lguide.passPlaceholder} className={`${INPUT} w-80 max-w-full`} value={lpass} onChange={(e) => setLpass(e.target.value)} disabled={busy !== null} />
              </div>
              <label className="flex flex-wrap items-center gap-2">
                Type {CONFIRM_WORD} to replace every login:
                <input className={`${INPUT} w-28`} value={lconfirm} onChange={(e) => setLconfirm(e.target.value)} disabled={busy !== null} />
                <button type="button" className={BTN_DANGER} disabled={busy !== null || !lfile || !lpass || (lguide.needsKey && !lkey) || lconfirm !== CONFIRM_WORD} onClick={restoreLogins}>{busy === "loginsRestore" ? "Restoring…" : "Restore logins"}</button>
              </label>
            </>
          )}
          {note?.at === "loginsRestore" && <p className="text-xs text-emerald-400">{note.text}</p>}
        </div>
      )}
    </div>
  );
}
