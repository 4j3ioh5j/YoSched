"use client";

import { useEffect, useRef, useState } from "react";
import { BASE_PATH } from "@/lib/base-path";
import { KeyFilePicker } from "@/app/settings/key-file-picker";
import { Section } from "../parts";

// Card #796 S3: the company's own backup key, on the company page (its administrators and the server
// administrators; the routes decide again). Made like the server's key: a key file to download, then
// checked with that file before it locks anything. Every file is locked to the server's key too.

export type CompanyKeyView = {
  key: { keyId: string; createdAt: string; verifiedAt: string | null } | null;
  pendingKey: { keyId: string; createdAt: string | null } | null;
  serverKey: { keyId: string; createdAt: string } | null;
};

const MIN_PASS = 12;
const BTN = "px-3 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 disabled:opacity-40 rounded text-white";
const BTN_QUIET = "px-3 py-1.5 text-xs bg-slate-700 hover:bg-slate-600 disabled:opacity-40 rounded text-white";
const BTN_DANGER = "px-3 py-1.5 text-xs bg-red-700 hover:bg-red-600 disabled:opacity-40 rounded text-white";
const INPUT = "bg-slate-800 border border-slate-600 rounded px-2 py-1 text-sm text-slate-100 disabled:opacity-50";

const day = (iso: string, zone?: string) => new Date(iso).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: zone });

/** What the company's key does, in plain words. */
export function companyKeySentence(v: CompanyKeyView, zone?: string): string {
  const own = v.key
    ? `The company's key was made ${day(v.key.createdAt, zone)} (${v.key.keyId}). New automatic backups of its schedules are locked with it and with the server's key: either key file opens them.`
    : "The company has no key of its own. Its schedules' automatic backups are locked with the server's key only, so only the server's key file opens them.";
  return v.serverKey ? own : `${own} No automatic backup can be made until a server administrator makes the server's key in Admin › Server.`;
}

async function errorOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  return body?.error ?? `The server answered ${res.status}`;
}

/** `onChanged`: called after each change this section made, so the page can read what depends on the key again. */
const UNREADABLE = "The server's answer couldn't be read. Reload the page.";
/** Review #5317: a broken or cut-off answer is null (shown as an error), never a throw. */
export async function keyViewOf(res: Response): Promise<CompanyKeyView | null> {
  const v = (await res.json().catch(() => null)) as CompanyKeyView | null;
  return v && typeof v === "object" && "key" in v && "pendingKey" in v && "serverKey" in v ? v : null;
}

export function CompanyKeySection({ companyId, onChanged }: { companyId: string; onChanged?: () => void }) {
  const api = `${BASE_PATH}/api/dir/companies/backup-key`;
  const [view, setView] = useState<CompanyKeyView | null>(null);
  const [busy, setBusy] = useState<null | "key" | "verify" | "remove">(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [kpass, setKpass] = useState("");
  const [kpass2, setKpass2] = useState("");
  const [vfile, setVfile] = useState<File | null>(null);
  const [vpass, setVpass] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const alive = useRef(true);
  const seq = useRef(0); // only the newest read's answer is shown

  /** One read of the view: the answer, or why there is none (never a throw). */
  async function read(): Promise<{ view: CompanyKeyView } | { error: string }> {
    const res = await fetch(`${api}?companyId=${encodeURIComponent(companyId)}`, { cache: "no-store" }).catch(() => null);
    if (!res) return { error: "The server couldn't be reached. Reload the page." };
    if (!res.ok) return { error: await errorOf(res) };
    const v = await keyViewOf(res);
    return v ? { view: v } : { error: UNREADABLE };
  }
  const show = (mine: number) => (r: { view: CompanyKeyView } | { error: string }) => {
    if (!alive.current || mine !== seq.current) return;
    if ("view" in r) setView(r.view); else setError(r.error);
  };
  async function reload() { const mine = ++seq.current; show(mine)(await read()); }
  useEffect(() => {
    alive.current = true;
    const mine = ++seq.current;
    read().then(show(mine));
    return () => { alive.current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId]);

  /** A change's answer is the new view (or a refusal); a 409 means the page was out of date. */
  async function adopt(res: Response | null, done: string | null) {
    if (!alive.current) return;
    if (!res) { setError("The server couldn't be reached. Try again."); return; }
    if (!res.ok) { setError(await errorOf(res)); if (res.status === 409) await reload(); return; }
    const v = await keyViewOf(res);
    if (!alive.current) return;
    if (!v) { setError(UNREADABLE); return; }
    seq.current++;
    setView(v);
    setNote(done);
    onChanged?.();
  }

  async function makeKey() {
    setBusy("key"); setError(null); setNote(null);
    try {
      const res = await fetch(`${api}?companyId=${encodeURIComponent(companyId)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ companyId, passphrase: kpass }) }).catch(() => null);
      if (!alive.current) return;
      if (!res) { setError("The server couldn't be reached. Try again."); return; }
      if (!res.ok) { setError(await errorOf(res)); return; }
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "YoSched company key.yosched-key";
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url; a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setKpass(""); setKpass2("");
      setNote(`The key file "${name}" was downloaded. Now check it below: choose that file and enter its passphrase.`);
      await reload();
      onChanged?.();
    } finally { if (alive.current) setBusy(null); }
  }

  async function verify() {
    if (!vfile) return;
    setBusy("verify"); setError(null); setNote(null);
    try {
      const fd = new FormData();
      fd.set("keyfile", vfile); fd.set("passphrase", vpass);
      const res = await fetch(`${api}/verify?companyId=${encodeURIComponent(companyId)}`, { method: "POST", body: fd }).catch(() => null);
      await adopt(res, "The key file works. New automatic backups of the company's schedules are locked with this key too.");
      if (res?.ok && alive.current) { setVfile(null); setVpass(""); }
    } finally { if (alive.current) setBusy(null); }
  }

  async function removeKey(keyId: string) {
    setBusy("remove"); setError(null); setNote(null);
    try {
      const res = await fetch(`${api}?companyId=${encodeURIComponent(companyId)}`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ companyId, keyId }) }).catch(() => null);
      await adopt(res, "The company's key was removed. Backups made with it still open with its key file.");
      if (alive.current) setConfirmRemove(false);
    } finally { if (alive.current) setBusy(null); }
  }

  const kpassOk = kpass.length >= MIN_PASS && kpass === kpass2;
  return (
    <Section title="Backup key" data-company-key=""
      help="Automatic backups of this company's schedules are always locked with the server's key. A key of the company's own lets its administrators open them too, without the server's key file.">
      {!view ? (error ? <p className="text-sm text-red-400" role="alert">{error}</p> : <p className="text-sm text-slate-500">Loading…</p>) : (
        <div className="space-y-4 rounded-lg border border-slate-700 p-4 text-sm text-slate-300">
          <p data-company-key-sentence="">{companyKeySentence(view)}</p>
          {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
          {note && <p className="text-sm text-emerald-400" role="status">{note}</p>}

          {view.key && (
            confirmRemove ? (
              <div className="space-y-2 rounded border border-red-800 p-3" data-company-key-remove="">
                <p>New automatic backups will be locked with the server&apos;s key only. Backups already made still open with this key&apos;s file, so keep it.</p>
                <div className="flex gap-2">
                  <button type="button" className={BTN_DANGER} disabled={busy !== null} onClick={() => void removeKey(view.key!.keyId)}>{busy === "remove" ? "Removing…" : "Remove the key"}</button>
                  <button type="button" className={BTN_QUIET} disabled={busy !== null} onClick={() => setConfirmRemove(false)}>Cancel</button>
                </div>
              </div>
            ) : <button type="button" className={BTN_QUIET} disabled={busy !== null} onClick={() => setConfirmRemove(true)}>Remove the key…</button>
          )}

          <div className="space-y-2">
            <h5 className="font-medium text-slate-200">{view.key ? "Make a new key" : "Make the company's key"}</h5>
            <p className="text-xs text-slate-500">
              You get a key file to download. Keep it, and its passphrase, away from this server and never in the backup folder. Also save a
              copy of the key file and the passphrase in your password manager. Without both, nobody, including YoSched, can open the backups with this key.
              {view.key ? " Keep the old key file too, until the automatic backups made with it have been removed." : ""}
            </p>
            <div className="flex flex-wrap gap-2">
              <label><span className="sr-only">Key passphrase</span><input type="password" autoComplete="new-password" placeholder="Key passphrase" className={INPUT} value={kpass} onChange={(e) => setKpass(e.target.value)} disabled={busy !== null} /></label>
              <label><span className="sr-only">Key passphrase again</span><input type="password" autoComplete="new-password" placeholder="Key passphrase again" className={INPUT} value={kpass2} onChange={(e) => setKpass2(e.target.value)} disabled={busy !== null} /></label>
              <button type="button" className={BTN} disabled={busy !== null || !kpassOk} onClick={() => void makeKey()}>{busy === "key" ? "Making…" : "Make key file"}</button>
            </div>
            {kpass2 && kpass !== kpass2 && <p className="text-xs text-amber-400">The two passphrases differ.</p>}
            {kpass && kpass.length < MIN_PASS && <p className="text-xs text-slate-500">At least {MIN_PASS} characters.</p>}
          </div>

          {view.pendingKey && (
            <div className="space-y-2 rounded border border-slate-700 p-3" data-company-key-pending="">
              <h5 className="font-medium text-slate-200">Check the new key ({view.pendingKey.keyId})</h5>
              <p className="text-xs text-slate-500">
                Choose the key file you just downloaded and enter its passphrase. YoSched locks a test backup with the new key and opens it
                with your file. Only then does the new key lock backups{view.key ? " (until then the current key does)" : ""}. The file is not kept on the server.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <KeyFilePicker file={vfile} onChange={setVfile} disabled={busy !== null} />
                <label><span className="sr-only">Key passphrase</span><input type="password" autoComplete="off" placeholder="Key passphrase" className={INPUT} value={vpass} onChange={(e) => setVpass(e.target.value)} disabled={busy !== null} /></label>
                <button type="button" className={BTN} disabled={busy !== null || !vfile || !vpass} onClick={() => void verify()}>{busy === "verify" ? "Checking…" : "Check key file"}</button>
              </div>
            </div>
          )}
        </div>
      )}
    </Section>
  );
}
