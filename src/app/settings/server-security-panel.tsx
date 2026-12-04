"use client";

import { useEffect, useState } from "react";
import { DecimalField } from "@/components/decimal-field";

// Card #612 S3a (r3 R2): the server's security settings, one set for every company and
// schedule on this server: require two-factor sign-in, and how long a trusted device is
// remembered. Only a server administrator sees and changes them. What is shown is always what
// the server last answered (the read on load, then each save's answer), never a guess.

type Saved = { requireTotp: boolean; deviceTrustDays: number; pendingLogins: number };
const URL = "/api/dir/security-settings";

export function ServerSecurityPanel({ onError }: { onError: (e: string | undefined) => void }) {
  const [saved, setSaved] = useState<Saved | null>(null);
  const [days, setDays] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    fetch(URL).then(async (res) => {
      if (!live) return;
      if (!res.ok) { onError("Couldn't read the server security settings."); return; }
      const d = await res.json() as Saved;
      if (live) { setSaved(d); setDays(d.deviceTrustDays); }
    }, () => { if (live) onError("Couldn't read the server security settings."); });
    return () => { live = false; };
  }, [onError]);

  async function save(next: { requireTotp: boolean; deviceTrustDays: number }) {
    if (saving) return;
    setSaving(true);
    onError(undefined);
    try {
      const res = await fetch(URL, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(next) });
      const d = await res.json().catch(() => ({})) as Partial<Saved> & { error?: string };
      if (!res.ok) onError(d.error || "Couldn't save");
      // Show what the server holds now: the save's answer, or a fresh read when it had none.
      const now = typeof d.requireTotp === "boolean" ? d as Saved : await fetch(URL).then((r) => (r.ok ? r.json() as Promise<Saved> : null), () => null);
      if (now) { setSaved(now); setDays(now.deviceTrustDays); }
    } finally {
      setSaving(false);
    }
  }

  if (!saved) return null;
  return (
    <div className="space-y-3 text-sm" data-server-security>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={saved.requireTotp}
          disabled={saving}
          className="accent-blue-500 disabled:opacity-50"
          data-require-totp
          onChange={() => {
            const next = !saved.requireTotp;
            if (next && !confirm(
              "Require two-factor sign-in for every login on this server?\n\n" +
              (saved.pendingLogins > 0
                ? `${saved.pendingLogins} login${saved.pendingLogins === 1 ? " hasn't" : "s haven't"} set it up yet. They'll be asked to set it up the next time they sign in, and can't use YoSched until they do.`
                : "Every active login already has it set up."),
            )) return;
            void save({ requireTotp: next, deviceTrustDays: saved.deviceTrustDays });
          }}
        />
        <span className="text-slate-200">Require two-factor sign-in for every login</span>
        {saved.requireTotp && saved.pendingLogins > 0 && (
          <span className="ml-auto text-xs text-amber-400">
            {saved.pendingLogins} login{saved.pendingLogins === 1 ? "" : "s"} still need{saved.pendingLogins === 1 ? "s" : ""} to set it up
          </span>
        )}
      </label>
      <div className="flex items-center gap-2 text-slate-400">
        <span>Trusted devices are remembered for</span>
        <DecimalField
          integer
          required
          min={1}
          max={365}
          aria-label="Days a trusted device is remembered"
          value={days ?? saved.deviceTrustDays}
          onValueChange={(v) => v != null && setDays(v)}
          disabled={saving}
          className="w-14 bg-slate-900 border border-slate-700 rounded px-1.5 py-0.5 text-xs font-mono text-slate-200 text-center focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:opacity-50"
        />
        <span>days before asking for a code again.</span>
        {days != null && days !== saved.deviceTrustDays && (
          <button
            disabled={saving}
            onClick={() => void save({ requireTotp: saved.requireTotp, deviceTrustDays: days })}
            className="ml-auto px-2 py-0.5 text-xs bg-blue-600 hover:bg-blue-500 text-white rounded transition-colors disabled:opacity-50"
          >
            {saving ? "Saving..." : "Save"}
          </button>
        )}
      </div>
      <p className="text-xs text-slate-500">These settings apply to every company and schedule on this server.</p>
    </div>
  );
}
