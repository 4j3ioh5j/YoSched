"use client";

/**
 * Card #1091 (owner, 2026-12-21): the connector key table both lists use (Import/Export › Connect: your own keys;
 * Settings › File Import: everyone's, AdminKeysList). Working keys show; stopped ones (revoked, past their end date, or
 * ended by a password change or sign-out) wait behind "Show N stopped keys". A working key that a call would still
 * refuse (the connector off, no import permission, a password to change, two-factor to set up) says Blocked and why
 * (review #7890).
 */
import { useCallback, useEffect, useRef, useState } from "react";

export type KeyState = "active" | "revoked" | "expired" | "ended";
export type PolicyBlock = "must-change-password" | "totp-setup" | "connector-off" | "no-permission";
export type KeyRowView = {
  id: string; name: string; createdAt: string; expiresAt: string; lastUsedAt: string | null; state: KeyState;
  mine: boolean; owner: string; scope: "send" | "send-get"; blockedBy?: PolicyBlock | null;
};

const STATE_TEXT: Record<KeyState, string> = {
  active: "Works", revoked: "Revoked", expired: "Expired",
  ended: "Stopped (password changed, signed out everywhere, or access changed or turned off)",
};
const BLOCK_TEXT: Record<PolicyBlock, string> = {
  "connector-off": "Blocked: the connector is turned off",
  "no-permission": "Blocked: this person may not import",
  "must-change-password": "Blocked: the password must be changed first",
  "totp-setup": "Blocked: two-factor sign-in must be set up first",
};
export function keyStateText(k: Pick<KeyRowView, "state" | "blockedBy">): string {
  return k.state === "active" && k.blockedBy && BLOCK_TEXT[k.blockedBy] ? BLOCK_TEXT[k.blockedBy] : STATE_TEXT[k.state] ?? k.state;
}
/** Working keys first in the table; the rest are stopped. */
export function splitKeys<K extends Pick<KeyRowView, "state">>(keys: readonly K[]): { working: K[]; stopped: K[] } {
  return { working: keys.filter((k) => k.state === "active"), stopped: keys.filter((k) => k.state !== "active") };
}

const BTN = "px-3 py-1.5 text-xs rounded disabled:opacity-40";
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { hour12: false, dateStyle: "medium", timeStyle: "short" }) : "Never");
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });

export function KeysTable({ keys, showPerson, busy, onRevoke }: {
  keys: readonly KeyRowView[]; showPerson: boolean; busy: boolean; onRevoke: (k: KeyRowView) => void;
}) {
  const [showStopped, setShowStopped] = useState(false);
  const { working, stopped } = splitKeys(keys);
  const rows = showStopped ? [...working, ...stopped] : working;
  if (keys.length === 0) return <p className="text-xs text-slate-500" data-keys-empty>No keys yet.</p>;
  return (
    <div className="space-y-1" data-keys-table>
      {working.length === 0 && <p className="text-xs text-slate-500" data-keys-none-working>No working keys.</p>}
      {rows.length > 0 && (
        <table className="w-full text-xs">
          <thead className="text-slate-400">
            <tr>
              <th className="p-1 text-left font-normal">Key</th>
              {showPerson && <th className="p-1 text-left font-normal">Person</th>}
              <th className="p-1 text-left font-normal">Made</th>
              <th className="p-1 text-left font-normal">Works until</th>
              <th className="p-1 text-left font-normal">Last used</th>
              <th className="p-1 text-left font-normal">State</th>
              <th className="p-1 text-left font-normal">Can</th>
              <th className="p-1" />
            </tr>
          </thead>
          <tbody>
            {rows.map((k) => (
              <tr key={k.id} className="border-t border-slate-800" data-key-row={k.id} data-key-state={k.state}>
                <td className="p-1">{k.name}</td>
                {showPerson && <td className="p-1">{k.owner}</td>}
                <td className="p-1">{when(k.createdAt)}</td>
                <td className="p-1">{day(k.expiresAt)}</td>
                <td className="p-1">{when(k.lastUsedAt)}</td>
                <td className={`p-1 ${k.state === "active" && k.blockedBy ? "text-amber-300" : ""}`}>{keyStateText(k)}</td>
                <td className="p-1" data-connector-scope>{k.scope === "send-get" ? "Send and Get" : "Send only"}</td>
                <td className="p-1 text-right">{k.state !== "revoked" && (
                  <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} disabled={busy} onClick={() => onRevoke(k)}>Revoke</button>
                )}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {stopped.length > 0 && (
        <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} data-keys-toggle-stopped onClick={() => setShowStopped((v) => !v)}>
          {showStopped ? "Hide stopped keys" : `Show ${stopped.length} stopped key${stopped.length === 1 ? "" : "s"}`}
        </button>
      )}
    </div>
  );
}

/** The all-keys list (users:edit): Settings › File Import, and the Connect dialog for an admin who cannot open Settings.
 *  Its own load; a late answer never lands after unmount or after a newer load. A 403 shows nothing. */
export function AdminKeysList({ header, refresh = 0, onChanged }: {
  header?: React.ReactNode;
  /** Review #7894: bump it to reload (the Connect dialog does, after the person's own list changed). */
  refresh?: number;
  /** Called after a revoke here, so a list beside it (the dialog's own keys) reloads too. */
  onChanged?: () => void;
} = {}) {
  const [keys, setKeys] = useState<KeyRowView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  const seq = useRef(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; seq.current++; }; }, []);

  const load = useCallback(async () => {
    const my = ++seq.current;
    try {
      const r = await fetch("/api/settings/connector-keys", { cache: "no-store" });
      const b = await r.json().catch(() => null) as { keys?: unknown; error?: unknown } | null;
      if (!mounted.current || my !== seq.current) return;
      if (r.status === 403) { setForbidden(true); return; }
      if (r.ok && b && Array.isArray(b.keys)) { setKeys(b.keys as KeyRowView[]); setError(null); return; }
      setError(typeof b?.error === "string" ? b.error : `The server answered ${r.status}.`);
    } catch (e) {
      if (mounted.current && my === seq.current) setError(e instanceof Error ? e.message : "Could not load the keys.");
    }
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load, refresh]);

  async function revoke(k: KeyRowView) {
    if (!window.confirm(`Revoke the key "${k.name}" of ${k.owner}? A spreadsheet using it stops reaching YoSched.`)) return;
    setBusy(true);
    try {
      const r = await fetch(`/api/settings/connector-keys?id=${encodeURIComponent(k.id)}`, { method: "DELETE" });
      const b = await r.json().catch(() => null) as { error?: unknown } | null;
      if (!mounted.current) return;
      // The reload clears an old error, so a refused revoke's reason is set after it (404: already gone, the reload shows it).
      await load();
      if (mounted.current && !r.ok && r.status !== 404) setError(typeof b?.error === "string" ? b.error : `The server answered ${r.status}.`);
      if (mounted.current) onChanged?.();
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : "Could not revoke the key.");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  if (forbidden) return null;
  return (
    <div data-admin-keys className="space-y-1">
      {(keys || error) && header}
      {error && (
        <p className="text-xs text-red-400">{error} <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} onClick={() => void load()}>Try again</button></p>
      )}
      {keys && <KeysTable keys={keys} showPerson busy={busy} onRevoke={(k) => void revoke(k)} />}
    </div>
  );
}
