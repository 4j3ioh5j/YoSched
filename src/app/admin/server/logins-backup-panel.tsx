"use client";

import { useRef, useState } from "react";
import { useTimeZone } from "@/app/time-zone-provider";
import { CONFIRM_WORD } from "@/lib/backup/reminder";
import { BASE_PATH } from "@/lib/base-path";
import { KeyFilePicker, BackupFilePicker } from "@/app/settings/key-file-picker";
import { backupKindOf, restoreGuide, HEAD_BYTES, type BackupKind } from "@/app/settings/restore-kind";

// Card #753 slice A: the logins backup on Admin › Server (moved from a schedule's Settings, card #612
// S2a r1 / S2c): download one, locked with a passphrase, and restore one. It holds every login, the
// sign-in rules, the companies' and schedules' names and addresses, and this server's name, id and
// backup settings. Server administrators only (the routes refuse anyone else).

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

export function LoginsBackupPanel({ onError }: { onError: (e: string | undefined) => void }) {
  const { zone } = useTimeZone();
  const [busy, setBusy] = useState<null | "logins" | "loginsRestore">(null);
  const [note, setNote] = useState<{ at: "download" | "loginsRestore"; text: string } | null>(null);
  const [pass, setPass] = useState("");
  const [pass2, setPass2] = useState("");
  const [lfile, setLfile] = useState<File | null>(null);
  const [lkey, setLkey] = useState<File | null>(null);
  const [lpass, setLpass] = useState("");
  const [lconfirm, setLconfirm] = useState("");
  const [lread, setLread] = useState<{ file: File; kind: BackupKind } | null>(null);
  const lpicked = useRef<File | null>(null);

  const fail = (e: string) => { onError(e); setNote(null); };
  const lkind = lfile && lread && lread.file === lfile ? lread.kind : null;
  const lguide = restoreGuide(lkind, (iso) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: zone }));

  async function download() {
    setBusy("logins"); onError(undefined); setNote(null);
    try {
      const res = await fetch("/api/backup/directory", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ passphrase: pass }) });
      if (!res.ok) return fail(await errorOf(res));
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "YoSched logins.yosched-backup";
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url; a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setPass(""); setPass2("");
      setNote({ at: "download", text: `Saved as "${name}". Keep it somewhere safe, away from this server, and keep the passphrase separately.` });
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
      setNote({ at: "loginsRestore", text: loginsRestoreText((await res.json()) as RestoreOut) });
      setTimeout(() => { window.location.href = `${BASE_PATH}/login`; }, 4000);
    } finally { setBusy(null); }
  }

  const passOk = pass.length >= MIN_PASS && pass === pass2;
  return (
    <div className="space-y-6 text-sm text-slate-300">
      <div className="space-y-2">
        <h4 className="font-medium text-slate-200">Download the server backup</h4>
        <p className="text-xs text-slate-500">Every login (with its password and two-factor key), the sign-in rules, the companies&apos; and schedules&apos; names and addresses, and this server&apos;s name and backup settings. A schedule&apos;s own backup holds none of these. Locked with a passphrase you choose now, of at least {MIN_PASS} characters; nobody, including YoSched, can recover a forgotten one. To rebuild a server, restore this file first, then each schedule&apos;s backup.</p>
        <div className="flex flex-wrap gap-2">
          <label><span className="sr-only">Passphrase</span><input type="password" autoComplete="new-password" placeholder="Passphrase" aria-label="Passphrase" className={INPUT} value={pass} onChange={(e) => setPass(e.target.value)} disabled={busy !== null} /></label>
          <label><span className="sr-only">Passphrase again</span><input type="password" autoComplete="new-password" placeholder="Passphrase again" aria-label="Passphrase again" className={INPUT} value={pass2} onChange={(e) => setPass2(e.target.value)} disabled={busy !== null} /></label>
          <button type="button" className={BTN} disabled={busy !== null || !passOk} onClick={download}>{busy === "logins" ? "Preparing…" : "Download server backup"}</button>
        </div>
        {pass2 && pass !== pass2 && <p className="text-xs text-amber-400">The two passphrases differ.</p>}
        {note?.at === "download" && <p className="text-xs text-emerald-400">{note.text}</p>}
      </div>

      <div className="border-t border-slate-700 pt-4 space-y-2">
        <h4 className="font-medium text-slate-200">Restore a server backup</h4>
        <p className="text-xs text-slate-500">Sign-ins, and which schedule rows they belong to, return to the file&apos;s state, and so do this server&apos;s name and backup settings (it keeps its own id). Anyone added or changed since loses it; their schedule rows and history stay. Companies and schedules this server has take back the names and addresses saved in the file; every address they ever had keeps forwarding. Companies and schedules in the file that this server doesn&apos;t have are not made here: rebuild them further down this page, under Server maintenance.</p>
        <p className="text-xs text-slate-500">Everyone is signed out, you included. A copy of the current state is saved on the server first, and restoring that copy undoes this.</p>
        <div className="flex flex-wrap items-center gap-2">
          Server backup file (a logins backup from an earlier YoSched works too):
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
              <label><span className="sr-only">{lguide.passPlaceholder}</span><input type="password" autoComplete="off" placeholder={lguide.passPlaceholder} aria-label={lguide.passPlaceholder} className={`${INPUT} w-80 max-w-full`} value={lpass} onChange={(e) => setLpass(e.target.value)} disabled={busy !== null} /></label>
            </div>
            <label className="flex flex-wrap items-center gap-2">
              Type {CONFIRM_WORD} to replace every login:
              <input className={`${INPUT} w-28`} value={lconfirm} onChange={(e) => setLconfirm(e.target.value)} disabled={busy !== null} />
              <button type="button" className={BTN_DANGER} disabled={busy !== null || !lfile || !lpass || (lguide.needsKey && !lkey) || lconfirm !== CONFIRM_WORD} onClick={restoreLogins}>{busy === "loginsRestore" ? "Restoring…" : "Restore server backup"}</button>
            </label>
          </>
        )}
        {note?.at === "loginsRestore" && <p className="text-xs text-emerald-400">{note.text}</p>}
      </div>
    </div>
  );
}
