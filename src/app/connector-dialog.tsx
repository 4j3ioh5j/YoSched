"use client";

/**
 * Card #1029 S1: the Spreadsheet connector dialog (Import/Export › Spreadsheet connector…). A person who
 * may merge makes their own connector keys for THIS schedule (the page's address names it), with their
 * password (and two-factor code); a key is shown once, here, and never again. Admins who can edit users
 * see and revoke every key of the schedule. "Download the Excel macro" builds the macro in the browser
 * from this page's address (src/lib/connector-macro.ts).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useEscape } from "@/lib/use-escape";
import { BASE_PATH } from "@/lib/base-path";
import { connectorMacro, macroAddress, MACRO_FILE_NAME } from "@/lib/connector-macro";
import { useScheduleInfo } from "./schedule-providers";

type KeyRowView = { id: string; name: string; createdAt: string; expiresAt: string; lastUsedAt: string | null; state: "active" | "revoked" | "expired" | "ended"; mine: boolean; owner: string };
type ListBody = { maxDays: number; canManageAll: boolean; keys: KeyRowView[] };

const BTN = "px-3 py-1.5 text-xs rounded disabled:opacity-40";
const INPUT = "bg-slate-800 border border-slate-600 rounded px-2 py-1 text-sm text-slate-100 disabled:opacity-50";
const STATE_TEXT: Record<KeyRowView["state"], string> = {
  active: "Works", revoked: "Revoked", expired: "Expired",
  ended: "Stopped (password changed, signed out everywhere, or access changed or turned off)",
};
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { hour12: false, dateStyle: "medium", timeStyle: "short" }) : "Never");
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });

/** The macro's address: this page's origin + basePath + the schedule's /<company>/<schedule>. */
export function connectorAddress(origin: string, schedulePrefix: string): string | null {
  return macroAddress(origin, `${BASE_PATH}${schedulePrefix}`);
}

export function ConnectorDialog({ onClose }: { onClose: () => void }) {
  useEscape(onClose);
  const schedulePrefix = useScheduleInfo()?.prefix ?? null;
  const [list, setList] = useState<ListBody | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [days, setDays] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [needTotp, setNeedTotp] = useState(false);
  const [made, setMade] = useState<{ name: string; token: string; expiresAt: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const mounted = useRef(true);
  const seq = useRef(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; seq.current++; }; }, []);

  const load = useCallback(async () => {
    const my = ++seq.current;
    try {
      const r = await fetch("/api/schedule/merge/connector-keys", { cache: "no-store" });
      const b = await r.json().catch(() => null);
      if (!mounted.current || my !== seq.current) return;
      if (r.ok && Array.isArray(b?.keys)) {
        setList(b as ListBody); setError(null);
        setDays((d) => d || String(Math.min(90, (b as ListBody).maxDays)));
      } else { setList(null); setError(b?.error ?? `The server answered ${r.status}.`); }
    } catch (e) {
      if (mounted.current && my === seq.current) setError(e instanceof Error ? e.message : "Could not load the keys.");
    }
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);

  async function create() {
    if (busy) return;
    const d = Number(days.trim());
    setBusy(true); setError(null); setMade(null); setCopied(false);
    try {
      const r = await fetch("/api/schedule/merge/connector-keys", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, days: d, password, ...(totp.trim() ? { totpCode: totp.trim() } : {}) }),
      });
      const b = await r.json().catch(() => null);
      if (!mounted.current) return;
      setPassword(""); setTotp("");
      if (r.status === 201 && typeof b?.token === "string") {
        setMade({ name: b.name, token: b.token, expiresAt: b.expiresAt }); setName(""); setNeedTotp(false);
        void load();
      } else {
        if (b?.needTotp) setNeedTotp(true);
        setError(b?.error ?? `The server answered ${r.status}.`);
      }
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : "Could not make the key.");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function revoke(k: KeyRowView) {
    if (busy) return;
    if (!window.confirm(`Revoke the key "${k.name}"${k.mine ? "" : ` of ${k.owner}`}? A spreadsheet using it stops reaching YoSched.`)) return;
    setBusy(true); setError(null);
    try {
      const r = await fetch(`/api/schedule/merge/connector-keys?id=${encodeURIComponent(k.id)}`, { method: "DELETE" });
      const b = await r.json().catch(() => null);
      if (!mounted.current) return;
      if (!r.ok) setError(b?.error ?? `The server answered ${r.status}.`);
      void load();
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : "Could not revoke the key.");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  function downloadMacro() {
    const address = schedulePrefix === null ? null : connectorAddress(window.location.origin, schedulePrefix);
    if (!address) { setError("This page's address can't be written into the macro."); return; }
    const blob = new Blob([connectorMacro(address)], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = MACRO_FILE_NAME;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  async function copy() {
    if (!made) return;
    try { await navigator.clipboard.writeText(made.token); if (mounted.current) setCopied(true); }
    catch { if (mounted.current) setError("Copy didn't work here: select the key and copy it yourself."); }
  }

  const canMake = !busy && name.trim().length > 0 && password.length > 0 && /^\d+$/.test(days.trim()) && (!needTotp || /^\d{6}$/.test(totp.replace(/\s+/g, "")));

  return (
    <div data-print-hide className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50" onClick={onClose}>
      <div data-connector-dialog className="bg-slate-900 border border-slate-700 rounded-lg w-[min(52rem,95vw)] max-h-[85vh] overflow-y-auto p-5 space-y-3 text-sm text-slate-300"
        onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Spreadsheet connector">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-100">Spreadsheet connector</h2>
          <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} onClick={onClose}>Close</button>
        </div>
        <p className="text-xs text-slate-400">
          A connector key lets an Excel macro on your Windows computer reach this schedule as you. Make a key, download the
          macro, import it into Excel (Developer › Visual Basic › File › Import File), run YoSchedSetup and paste the key, then
          run YoSchedTestConnection. Then, with your workbook open, run YoSchedSendWorkbook: a copy goes to YoSched, and
          Merge with a file offers it as &ldquo;Sent from your spreadsheet&rdquo; (Use it).
        </p>
        {error && <p className="text-xs text-red-400" role="alert">{error}</p>}

        {made && (
          <div data-connector-token className="border border-amber-500/60 rounded p-3 space-y-2 bg-amber-950/30">
            <p className="text-xs text-amber-200">Your new key &quot;{made.name}&quot; (works until {day(made.expiresAt)}). Copy it now: YoSched won&apos;t show it again. Keep it private; anyone with it can reach the schedule as you.</p>
            <div className="flex gap-2 items-center">
              <input readOnly className={`${INPUT} font-mono text-xs flex-1`} value={made.token} onFocus={(e) => e.currentTarget.select()} aria-label="The new connector key" />
              <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} onClick={() => void copy()}>{copied ? "Copied" : "Copy"}</button>
              <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} onClick={() => { setMade(null); setCopied(false); }}>Done</button>
            </div>
          </div>
        )}

        {list && (
          <>
            <div className="flex flex-wrap gap-2 items-end border-t border-slate-800 pt-3">
              <label className="flex flex-col text-xs gap-1">Name of the key
                <input className={`${INPUT} w-48`} maxLength={60} value={name} placeholder="Office PC" onChange={(e) => setName(e.target.value)} />
              </label>
              <label className="flex flex-col text-xs gap-1">Days it works (1 to {list.maxDays})
                <input className={`${INPUT} w-20`} inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
              </label>
              <label className="flex flex-col text-xs gap-1">Your password
                <input type="password" autoComplete="current-password" className={`${INPUT} w-44`} value={password} onChange={(e) => setPassword(e.target.value)} />
              </label>
              <label className="flex flex-col text-xs gap-1">{needTotp ? "Two-factor code" : "Two-factor code (if you use it)"}
                <input inputMode="numeric" autoComplete="one-time-code" className={`${INPUT} w-28`} value={totp} onChange={(e) => setTotp(e.target.value)} />
              </label>
              <button type="button" className={`${BTN} bg-indigo-700 text-indigo-50`} disabled={!canMake} onClick={() => void create()}>Make a key</button>
              <button type="button" className={`${BTN} bg-slate-700 text-slate-200 ml-auto`} onClick={downloadMacro} title="A macro module for Windows desktop Excel, made for this schedule's address. It holds no key.">Download the Excel macro</button>
            </div>

            {list.keys.length === 0 ? <p className="text-xs text-slate-500">No keys yet.</p> : (
              <table className="w-full text-xs">
                <thead className="text-slate-400">
                  <tr>
                    <th className="p-1 text-left font-normal">Key</th>
                    {list.canManageAll && <th className="p-1 text-left font-normal">Person</th>}
                    <th className="p-1 text-left font-normal">Made</th>
                    <th className="p-1 text-left font-normal">Works until</th>
                    <th className="p-1 text-left font-normal">Last used</th>
                    <th className="p-1 text-left font-normal">State</th>
                    <th className="p-1" />
                  </tr>
                </thead>
                <tbody>
                  {list.keys.map((k) => (
                    <tr key={k.id} className="border-t border-slate-800">
                      <td className="p-1">{k.name}</td>
                      {list.canManageAll && <td className="p-1">{k.owner}</td>}
                      <td className="p-1">{when(k.createdAt)}</td>
                      <td className="p-1">{day(k.expiresAt)}</td>
                      <td className="p-1">{when(k.lastUsedAt)}</td>
                      <td className="p-1">{STATE_TEXT[k.state]}</td>
                      <td className="p-1 text-right">{k.state !== "revoked" && (
                        <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} disabled={busy} onClick={() => void revoke(k)}>Revoke</button>
                      )}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
        {!list && !error && <p className="text-xs text-slate-500">Loading…</p>}
      </div>
    </div>
  );
}
