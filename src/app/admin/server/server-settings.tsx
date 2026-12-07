"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ServerSecurityPanel } from "@/app/settings/server-security-panel";
import { AutoBackupSection } from "@/app/settings/auto-backup-section";
import { LoginsBackupPanel } from "./logins-backup-panel";

// Card #753 slice A: the server's own settings on Admin › Server, tied to no company or schedule: this
// server (its name and permanent id), its sign-in rules, its automatic backup (own key, time zone and
// keep counts) and its backup file (download and restore). Server administrators only.

const BTN = "px-3 py-1.5 text-xs bg-blue-600 hover:bg-blue-500 disabled:opacity-40 rounded text-white";
const INPUT = "bg-slate-800 border border-slate-600 rounded px-2 py-1 text-sm text-slate-100 disabled:opacity-50";

async function errorOf(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  return body?.error ?? `The server answered ${res.status}`;
}

function Section({ title, description, attr, children }: { title: string; description: string; attr: string; children: (onError: (e: string | undefined) => void) => React.ReactNode }) {
  const [error, setError] = useState<string | undefined>();
  const onError = useCallback((e: string | undefined) => setError(e), []);
  return (
    <section className="space-y-3 rounded border border-slate-700 p-4" {...{ [attr]: "" }}>
      <div>
        <h2 className="text-base font-semibold text-slate-100">{title}</h2>
        <p className="text-xs text-slate-400">{description}</p>
      </div>
      {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
      {children(onError)}
    </section>
  );
}

/** This server's name (editable) and its permanent id. What is shown is what the server last answered. */
function ServerIdentity({ onError }: { onError: (e: string | undefined) => void }) {
  const [saved, setSaved] = useState<{ id: string; name: string } | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const router = useRouter(); // card #613: the page's title and crumbs show the saved name
  useEffect(() => {
    alive.current = true;
    fetch("/api/server/name", { cache: "no-store" })
      .then(async (res) => (res.ok ? ((await res.json()) as { id: string; name: string }) : Promise.reject(await errorOf(res))))
      .then((v) => { if (alive.current) { setSaved(v); setName(v.name); } })
      .catch((e: unknown) => { if (alive.current) onError(typeof e === "string" ? e : "Could not reach the server"); });
    return () => { alive.current = false; };
  }, [onError]);

  async function save() {
    setBusy(true); onError(undefined);
    try {
      const res = await fetch("/api/server/name", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
      if (!res.ok) { onError(await errorOf(res)); return; }
      const v = (await res.json()) as { id: string; name: string };
      if (alive.current) { setSaved(v); setName(v.name); router.refresh(); }
    } finally { if (alive.current) setBusy(false); }
  }

  if (!saved) return <p className="text-sm text-slate-500">Loading…</p>;
  return (
    <div className="space-y-2 text-sm text-slate-300">
      <label className="flex flex-wrap items-center gap-2">
        Name
        <input className={`${INPUT} w-72 max-w-full`} value={name} maxLength={100} onChange={(e) => setName(e.target.value)} disabled={busy} />
        <button type="button" className={BTN} disabled={busy || !name.trim() || name.trim() === saved.name} onClick={save}>{busy ? "Saving…" : "Save"}</button>
      </label>
      <p>Server id: <span className="font-mono text-xs text-slate-200" data-server-id>{saved.id}</span></p>
      <p className="text-xs text-slate-500">The id never changes. Every server backup records it, so a backup always says which server it came from.</p>
    </div>
  );
}

/** Card #753 slice G: the server's public address, the install value (AUTH_URL), or what is missing without it. */
export function PublicAddressLine({ address }: { address: string | null }) {
  if (!address) {
    return (
      <p className="text-sm text-amber-300" data-public-address-missing="">
        Public address: Not set. Sign-in links and search listings need it: set AUTH_URL in the server&apos;s settings file, then restart the server.
      </p>
    );
  }
  return (
    <div className="space-y-1 text-sm text-slate-300">
      <p>Public address: <span className="font-mono text-xs text-slate-200" data-public-address="">{address}</span></p>
      <p className="text-xs text-slate-500">
        Set when the server is installed (AUTH_URL in the server&apos;s settings file); a change applies after the server restarts.
        Every company and schedule address is a path under it.
      </p>
    </div>
  );
}

export function ServerSettings({ publicAddress }: { publicAddress: string | null }) {
  return (
    <div className="space-y-6">
      <Section attr="data-server-identity" title="This server" description="Its name, its public address, and the id that tells it apart from any other YoSched server.">
        {(onError) => <><ServerIdentity onError={onError} /><PublicAddressLine address={publicAddress} /></>}
      </Section>
      <Section attr="data-server-security" title="Sign-in rules" description="For every company and schedule on this server: whether two-factor sign-in is required, and how long a trusted device is remembered.">
        {(onError) => <ServerSecurityPanel onError={onError} />}
      </Section>
      <Section attr="data-server-backup" title="Automatic server backups" description="The server's own daily backup of every login, the sign-in rules, and the companies' and schedules' names and addresses, with its own key, time and time zone. Each schedule's own data has its own backup, in that schedule's Settings.">
        {(onError) => <AutoBackupSection onError={onError} api="/api/server/backup/auto" serverZone what="every login and the server's settings" />}
      </Section>
      <Section attr="data-logins-backup" title="Server backup file" description="Download a backup of the server's part now, or restore one.">
        {(onError) => <LoginsBackupPanel onError={onError} />}
      </Section>
    </div>
  );
}
