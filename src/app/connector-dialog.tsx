"use client";

/**
 * Card #1029 S1: the Spreadsheet connector dialog (Import/Export › Spreadsheet connector…). A person who
 * may merge makes their own connector keys for THIS schedule (the page's address names it), with their
 * password (and two-factor code); a key is shown once, here, and never again. Card #1091: only the person's own
 * keys are listed here (working ones; stopped ones behind a link); admins see everyone's in Settings › File Import
 * (or here, under a link, when they cannot open Settings). "Get the Excel macro" builds the macro in the browser
 * from this page's address (src/lib/connector-macro.ts).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useEscape } from "@/lib/use-escape";
import { BASE_PATH } from "@/lib/base-path";
import { connectorMacro, macroAddress, MACRO_FILE_NAME } from "@/lib/connector-macro";
import { useScheduleInfo } from "./schedule-providers";
import { AdminKeysList, KeysTable, type KeyRowView } from "./connector-keys-list";

export type AuditRow = { at: string; keyId: string; keyName: string; kind: string; cells: number; outcome: string };
type ListBody = { maxDays: number; maxGetDays: number | null; canManageAll: boolean; isAdmin: boolean; settingsView: boolean; keys: KeyRowView[]; audit: AuditRow[] };

/** Card #1029 S3: the keys route's reply, read defensively. A key without `scope` (a server from before S3) is
 *  "send" (a new page never claims a Get key an old server didn't make); no `maxGetDays` → no Get choice. */
export function parseKeyList(b: unknown): ListBody | null {
  const o = b as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || !Array.isArray(o.keys) || typeof o.maxDays !== "number") return null;
  // Card #1091: own keys only (a server from before #1091 still sends an admin everyone's, each with mine).
  const keys = (o.keys as Record<string, unknown>[]).filter((k) => k && k.mine === true)
    .map((k) => ({ ...(k as unknown as KeyRowView), scope: k.scope === "send-get" ? "send-get" as const : "send" as const }));
  const audit = Array.isArray(o.audit) ? (o.audit as AuditRow[]).filter((r) => r && typeof r.keyId === "string" && typeof r.at === "string") : [];
  return { maxDays: o.maxDays, maxGetDays: typeof o.maxGetDays === "number" ? o.maxGetDays : null, canManageAll: o.canManageAll === true, isAdmin: o.isAdmin === true, settingsView: o.settingsView === true, keys, audit };
}

/** The audit rows by key (newest first, as served): keys still listed first, then "Earlier keys" (revoked and
 *  pruned, or deleted by a restore): their reads stay on record (review #7462 W3). */
export function auditGroups(audit: readonly AuditRow[], keyIds: ReadonlySet<string>): { listed: { keyId: string; keyName: string; count: number; rows: AuditRow[] }[]; earlier: { keyId: string; keyName: string; count: number; rows: AuditRow[] }[] } {
  const by = new Map<string, AuditRow[]>();
  for (const r of audit) by.set(r.keyId, [...(by.get(r.keyId) ?? []), r]);
  const groups = [...by].map(([keyId, rows]) => ({ keyId, keyName: rows[0].keyName, count: rows.length, rows: rows.slice(0, AUDIT_ROWS_SHOWN) }));
  return { listed: groups.filter((g) => keyIds.has(g.keyId)), earlier: groups.filter((g) => !keyIds.has(g.keyId)) };
}
const AUDIT_ROWS_SHOWN = 20;

/** Card #1041: the setup steps follow the person's computer: a Mac by navigator.platform ("MacIntel") or the user agent
 *  ("Macintosh"); anything else gets the Windows steps. Card #1042 (owner): only that computer's; no switch to the other. */
export function isMacPlatform(userAgent: string, platform: string): boolean {
  return /^Mac/i.test(platform) || /Macintosh|Mac OS X/.test(userAgent);
}

/** Card #1041 (owner, 2026-12-18): one action per step, no Developer tab, the menus each platform's Excel has. */
function SetupSteps({ mac }: { mac: boolean }) {
  return (
    <ol data-connector-steps={mac ? "mac" : "windows"} className="list-decimal pl-5 text-xs text-slate-300 space-y-0.5">
      <li>Make a key below, click Copy, and click Get the Excel macro (your browser saves it).</li>
      <li>In Excel, open a new blank workbook.</li>
      <li>Open the macro editor: {mac ? <>the menu bar&apos;s Tools › Macro › Visual Basic Editor</> : <>press Alt+F11</>}.</li>
      <li>In the editor: File › Import File, choose {MACRO_FILE_NAME} (where your browser saved it), then close the editor.</li>
      <li>Run the setup: {mac ? <>Tools › Macro › Macros</> : <>press Alt+F8</>}, choose YoSchedSetup, click Run, and paste the key.</li>
    </ol>
  );
}

/** Card #1042 (owner, 2026-12-18): what the connector is, said plainly (a macro: code on the person's computer), the
 *  way without it, and the steps for this computer only; nothing here names the other computer. */
export function ConnectorIntro({ mac }: { mac: boolean }) {
  return (
    <>
      <p data-connector-notice className="text-xs text-amber-200 border border-amber-700/60 rounded px-2 py-1.5">
        The connector is a macro: code that runs in Excel on your computer and sends your workbook to YoSched over the
        internet. If your workplace has rules about macros or running code, check with IT before you use it. You
        don&apos;t need it: Import and Export do the same by hand, without a macro.
      </p>
      <p className="text-xs text-slate-400">
        A connector key lets the macro reach this schedule as you, from {mac ? "desktop Excel for Mac" : "desktop Excel on Windows"}.
        Set it up once:
      </p>
      <SetupSteps mac={mac} />
      <p className="text-xs text-slate-400">
        Setup tests the connection, adds a YoSched sheet with buttons to that workbook, and offers to save it as
        &ldquo;YoSched Connector.xlsm&rdquo;. Open it whenever you use the connector. With your schedule workbook open,
        click Send to YoSched: a copy goes to YoSched, and Import offers it as &ldquo;Sent from your spreadsheet&rdquo;
        (Use it). With a key that may also Get: Export in the original file&apos;s layout, Prepare for Get from YoSched,
        then click Get from YoSched to write those cells into that workbook and save it.
      </p>
    </>
  );
}

const BTN = "px-3 py-1.5 text-xs rounded disabled:opacity-40";
const INPUT = "bg-slate-800 border border-slate-600 rounded px-2 py-1 text-sm text-slate-100 disabled:opacity-50";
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
  const [allowGet, setAllowGet] = useState(false);
  const [made, setMade] = useState<{ name: string; token: string; expiresAt: string } | null>(null);
  const [copied, setCopied] = useState(false);
  // Card #1041: the dialog only opens on a click (never server-rendered), so navigator is read once here. Card #1042:
  // no switch to the other computer's steps; the macro file is made for this one.
  const [mac] = useState(() => typeof navigator !== "undefined" && isMacPlatform(navigator.userAgent, navigator.platform ?? ""));
  const mounted = useRef(true);
  const seq = useRef(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; seq.current++; }; }, []);

  const load = useCallback(async () => {
    const my = ++seq.current;
    try {
      const r = await fetch("/api/schedule/merge/connector-keys", { cache: "no-store" });
      const b = await r.json().catch(() => null);
      if (!mounted.current || my !== seq.current) return;
      const parsed = r.ok ? parseKeyList(b) : null;
      if (parsed) {
        setList(parsed); setError(null);
        setDays((d) => d || String(Math.min(90, parsed.maxDays)));
      } else { setList(null); setError(b?.error ?? `The server answered ${r.status}.`); }
    } catch (e) {
      if (mounted.current && my === seq.current) setError(e instanceof Error ? e.message : "Could not load the keys.");
    }
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load]);
  // Review #7894: the "everyone's keys" list (AdminKeysToggle) reloads when the person's own keys change here, and
  // this list reloads when a key is revoked there, so the two never disagree about the same key.
  const [ownChanged, setOwnChanged] = useState(0);

  async function create() {
    if (busy) return;
    const d = Number(days.trim());
    setBusy(true); setError(null); setMade(null); setCopied(false);
    try {
      const r = await fetch("/api/schedule/merge/connector-keys", {
        method: "POST", headers: { "content-type": "application/json" },
        // Card #1029 S3: `get` only when chosen (an unchosen key sends the same body as before S3).
        body: JSON.stringify({ name, days: d, password, ...(totp.trim() ? { totpCode: totp.trim() } : {}), ...(allowGet ? { get: true } : {}) }),
      });
      const b = await r.json().catch(() => null);
      if (!mounted.current) return;
      setPassword(""); setTotp("");
      if (r.status === 201 && typeof b?.token === "string") {
        setMade({ name: b.name, token: b.token, expiresAt: b.expiresAt }); setName(""); setNeedTotp(false); setAllowGet(false);
        void load(); setOwnChanged((n) => n + 1);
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
    if (!window.confirm(`Revoke the key "${k.name}"? A spreadsheet using it stops reaching YoSched.`)) return;
    setBusy(true); setError(null);
    try {
      const r = await fetch(`/api/schedule/merge/connector-keys?id=${encodeURIComponent(k.id)}`, { method: "DELETE" });
      const b = await r.json().catch(() => null);
      if (!mounted.current) return;
      if (!r.ok) setError(b?.error ?? `The server answered ${r.status}.`);
      void load(); setOwnChanged((n) => n + 1);
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : "Could not revoke the key.");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  function downloadMacro() {
    const address = schedulePrefix === null ? null : connectorAddress(window.location.origin, schedulePrefix);
    if (!address) { setError("This page's address can't be written into the macro."); return; }
    const blob = new Blob([connectorMacro(address, mac ? "mac" : "windows")], { type: "text/plain" });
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

  const dayCap = list ? (allowGet && list.maxGetDays !== null ? list.maxGetDays : list.maxDays) : 0;
  const groups = list ? auditGroups(list.audit, new Set(list.keys.map((k) => k.id))) : null;
  const canMake = !busy && Number(days.trim()) <= dayCap && name.trim().length > 0 && password.length > 0 && /^\d+$/.test(days.trim()) && (!needTotp || /^\d{6}$/.test(totp.replace(/\s+/g, "")));

  return (
    <div data-print-hide className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50" onClick={onClose}>
      <div data-connector-dialog className="bg-slate-900 border border-slate-700 rounded-lg w-[min(52rem,95vw)] max-h-[85vh] overflow-y-auto p-5 space-y-3 text-sm text-slate-300"
        onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Connect a spreadsheet">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-100">Connect a spreadsheet</h2>
          <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} onClick={onClose}>Close</button>
        </div>
        <ConnectorIntro mac={mac} />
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
              <label className="flex flex-col text-xs gap-1">Days it works (1 to {dayCap})
                <input className={`${INPUT} w-20`} inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
              </label>
              <label className="flex flex-col text-xs gap-1">Your password
                <input type="password" autoComplete="current-password" className={`${INPUT} w-44`} value={password} onChange={(e) => setPassword(e.target.value)} />
              </label>
              <label className="flex flex-col text-xs gap-1">{needTotp ? "Two-factor code" : "Two-factor code (if you use it)"}
                <input inputMode="numeric" autoComplete="one-time-code" className={`${INPUT} w-28`} value={totp} onChange={(e) => setTotp(e.target.value)} />
              </label>
              {list.maxGetDays !== null && (
                <label data-connector-allow-get className="flex items-center gap-1 text-xs basis-full">
                  <input type="checkbox" checked={allowGet} onChange={(e) => {
                    const on = e.target.checked;
                    setAllowGet(on);
                    if (on && list.maxGetDays !== null && Number(days.trim()) > list.maxGetDays) setDays(String(list.maxGetDays));
                  }} />
                  Also allow Get from YoSched (your spreadsheet reads the cells YoSched would write; at most {list.maxGetDays} days)
                </label>
              )}
              <button type="button" className={`${BTN} bg-indigo-700 text-indigo-50`} disabled={!canMake} onClick={() => void create()}>Make a key</button>
              <button type="button" className={`${BTN} bg-slate-700 text-slate-200 ml-auto`} onClick={downloadMacro} title={`A macro for ${mac ? "desktop Excel for Mac" : "desktop Excel on Windows"}, made for this schedule's address. It holds no key.`}>Get the Excel macro</button>
            </div>

            <KeysTable keys={list.keys} showPerson={false} busy={busy} onRevoke={(k) => void revoke(k)} />
            {list.isAdmin && (list.settingsView
              ? <p data-connector-admin-hint className="text-xs text-slate-500">Everyone&apos;s keys are in Settings › File Import.</p>
              : <AdminKeysToggle refresh={ownChanged} onChanged={() => void load()} />)}
          </>
        )}
        {groups && (groups.listed.length > 0 || groups.earlier.length > 0) && (
          <div data-connector-audit className="border-t border-slate-800 pt-3 space-y-2">
            <h3 className="text-xs font-semibold text-slate-200">Your Gets from YoSched</h3>
            {[...groups.listed.map((g) => ({ ...g, earlier: false })), ...groups.earlier.map((g) => ({ ...g, earlier: true }))].map((g, i, all) => (
              <div key={g.keyId} className="space-y-1">
                {g.earlier && (i === 0 || !all[i - 1].earlier) && <p className="text-xs text-slate-400">Earlier keys</p>}
                <p className="text-xs text-slate-300">{g.keyName}: {g.count} {g.count === 1 ? "call" : "calls"}{g.count > AUDIT_ROWS_SHOWN ? ` (the last ${AUDIT_ROWS_SHOWN} shown)` : ""}</p>
                <ul className="text-xs text-slate-400 pl-3">
                  {g.rows.map((r, j) => (
                    <li key={j}>{when(r.at)} · {r.kind === "get" ? "Get" : "Marked as saved"} · {r.cells} {r.cells === 1 ? "cell" : "cells"} · {r.outcome === "ok" ? "done" : `refused (${r.outcome})`}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
        {!list && !error && <p className="text-xs text-slate-500">Loading…</p>}
      </div>
    </div>
  );
}

/** Card #1091 (review #7890): an admin (users:edit) who cannot open Settings still reaches everyone's keys here. */
function AdminKeysToggle({ refresh, onChanged }: { refresh: number; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-connector-admin-keys className="space-y-1">
      <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} onClick={() => setOpen((v) => !v)}>
        {open ? "Hide everyone's keys" : "Show everyone's keys"}
      </button>
      {open && <AdminKeysList refresh={refresh} onChanged={onChanged} />}
    </div>
  );
}
