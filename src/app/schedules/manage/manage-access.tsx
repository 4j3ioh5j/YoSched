"use client";

import { useEffect, useRef, useState } from "react";
import { BASE_PATH } from "@/lib/base-path";
import type { ManageOverview } from "@/lib/directory/manage-overview";

// Card #612 S4: the manage-access page's forms. One request at a time; after a change the page
// reloads from the server (what it shows is always the saved state). A login made here by a server
// administrator shows its temporary password once.

const field = "rounded border border-slate-600 bg-slate-900 px-2 py-1 text-slate-100";
const button = "rounded bg-blue-600 px-3 py-1 text-white disabled:opacity-50";

export function ManageAccess({ isServerAdmin, overview }: { isServerAdmin: boolean; overview: ManageOverview }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<{ email: string; password: string } | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  async function post(path: string, body: Record<string, unknown>, reload = true): Promise<Record<string, unknown> | null> {
    if (busy) return null;
    setBusy(true); setError(null);
    try {
      const res = await fetch(`${BASE_PATH}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const json = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!mounted.current) return null;
      if (!res.ok) { setError(typeof json.error === "string" ? json.error : "That didn't work. Try again."); return null; }
      if (reload) window.location.reload();
      return json;
    } catch {
      if (mounted.current) setError("The server couldn't be reached. Try again.");
      return null;
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const form = (e: React.FormEvent<HTMLFormElement>) => { e.preventDefault(); return new FormData(e.currentTarget); };

  // Card #612 S5a: schedule packages (export here, import on another server).
  const [checked, setChecked] = useState<{ source: { companyName: string; scheduleName: string; scheduleSlug: string }; logins: number; matchedHere: number } | null>(null);
  const [imported, setImported] = useState<{ address: string; notLinked: { email: string | null; name: string; reason: string }[] } | null>(null);
  const importForm = useRef<HTMLFormElement>(null);

  async function upload(path: string, body: FormData): Promise<Record<string, unknown> | null> {
    if (busy) return null;
    setBusy(true); setError(null);
    try {
      const res = await fetch(`${BASE_PATH}${path}`, { method: "POST", body });
      const json = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!mounted.current) return null;
      if (!res.ok) { setError(typeof json.error === "string" ? json.error : "That didn't work. Try again."); return null; }
      return json;
    } catch {
      if (mounted.current) setError("The server couldn't be reached. Try again.");
      return null;
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function exportSchedule(scheduleId: string, f: FormData) {
    const passphrase = String(f.get("passphrase") ?? "");
    if (passphrase !== String(f.get("again") ?? "")) { setError("The two passphrases are not the same."); return; }
    if (busy) return;
    setBusy(true); setError(null);
    try {
      const res = await fetch(`${BASE_PATH}/api/dir/schedules/export`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scheduleId, passphrase }) });
      if (!mounted.current) return;
      if (!res.ok) { const j = await res.json().catch(() => ({})) as { error?: unknown }; if (mounted.current) setError(typeof j.error === "string" ? j.error : "That didn't work. Try again."); return; }
      const blob = await res.blob();
      if (!mounted.current) return;
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "YoSched schedule.yosched-backup";
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob); a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    } catch {
      if (mounted.current) setError("The server couldn't be reached. Try again.");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  /** Check the chosen file; fill in the name and address from it, unless the file was changed meanwhile. */
  async function checkImport() {
    const el = importForm.current;
    if (!el) return;
    const f = new FormData(el);
    const file = f.get("file");
    const r = await upload(`/api/dir/schedules/import/check?companyId=${encodeURIComponent(String(f.get("companyId") ?? ""))}`, f);
    if (!r || !importForm.current) return;
    const now = (importForm.current.elements.namedItem("file") as HTMLInputElement | null)?.files?.[0];
    if (now !== file) return;
    const c = r as unknown as NonNullable<typeof checked>;
    setChecked(c);
    const name = importForm.current.elements.namedItem("name") as HTMLInputElement | null;
    const slug = importForm.current.elements.namedItem("slug") as HTMLInputElement | null;
    if (name && !name.value) name.value = c.source.scheduleName;
    if (slug && !slug.value) slug.value = c.source.scheduleSlug;
  }

  return (
    <div className="space-y-8">
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
      {made && (
        <p role="status" className="rounded border border-amber-600 p-3 text-sm text-amber-200" data-temp-password>
          Login {made.email} was made. Its temporary password, shown only now: <code>{made.password}</code>. They choose their own at first sign-in.
          <button type="button" className="ml-2 underline" onClick={() => window.location.reload()}>Done</button>
        </p>
      )}

      <section className="space-y-3" data-companies>
        <h2 className="text-lg font-semibold text-slate-100">Companies</h2>
        {overview.companies.map((c) => (
          <div key={c.id} className="rounded border border-slate-700 p-3 space-y-2" data-company={c.slug}>
            <h3 className="font-medium text-slate-200">{c.name} <span className="text-xs text-slate-500">/{c.slug}</span></h3>
            <ul className="text-sm text-slate-300">
              {overview.admins.filter((a) => a.companyId === c.id).map((a) => (
                <li key={a.loginId} className="flex items-center justify-between">
                  <span>{a.name} {a.email && <span className="text-slate-500">{a.email}</span>}</span>
                  {isServerAdmin && <button type="button" disabled={busy} className="text-red-400 hover:underline"
                    onClick={() => void post("/api/dir/companies/admins", { action: "remove", companyId: c.id, loginId: a.loginId })}>Remove</button>}
                </li>
              ))}
              {!overview.admins.some((a) => a.companyId === c.id) && <li className="text-slate-500">No company administrators.</li>}
            </ul>
            {isServerAdmin && (
              <form className="flex gap-2" onSubmit={(e) => { const f = form(e); void post("/api/dir/companies/admins", { companyId: c.id, email: String(f.get("email") ?? "") }); }}>
                <input name="email" type="email" required placeholder="Email of an existing login" className={`${field} flex-1`} />
                <button type="submit" disabled={busy} className={button}>Add administrator</button>
              </form>
            )}
          </div>
        ))}
        {isServerAdmin && (
          <form className="flex flex-wrap gap-2" onSubmit={(e) => { const f = form(e); void post("/api/dir/companies", { name: String(f.get("name") ?? ""), slug: String(f.get("slug") ?? "") }); }} data-new-company>
            <input name="name" required maxLength={100} placeholder="New company name" className={field} />
            <input name="slug" required maxLength={63} pattern="[a-z0-9][a-z0-9-]*" placeholder="address" className={field} />
            <button type="submit" disabled={busy} className={button}>Make company</button>
          </form>
        )}
      </section>

      <section className="space-y-3" data-access>
        <h2 className="text-lg font-semibold text-slate-100">Access</h2>
        {overview.schedules.length === 0 && <p className="text-slate-500">No schedules in these companies yet.</p>}
        {overview.schedules.map((s) => (
          <div key={s.id} className="rounded border border-slate-700 p-3 space-y-2" data-access-schedule={s.id}>
            <h3 className="font-medium text-slate-200">{s.name} <span className="text-xs text-slate-500">
              /{overview.companies.find((c) => c.id === s.companyId)?.slug}/{s.slug}</span></h3>
            <ul className="text-sm text-slate-300">
              {s.access.map((a) => (
                <li key={a.userId} className="flex items-center justify-between">
                  <span className={a.isActive ? "" : "text-slate-500 line-through"}>{a.name} {a.email && <span className="text-slate-500">{a.email}</span>} · {a.groupName}</span>
                  {a.isActive && a.email && <button type="button" disabled={busy} className="text-red-400 hover:underline"
                    onClick={() => void post("/api/dir/access", { scheduleId: s.id, action: "revoke", email: a.email })}>Revoke</button>}
                </li>
              ))}
            </ul>
            <form className="flex flex-wrap gap-2" onSubmit={async (e) => {
              const f = form(e);
              const email = String(f.get("email") ?? "");
              const r = await post("/api/dir/access", { scheduleId: s.id, action: "grant", email, groupId: String(f.get("groupId") ?? ""), name: String(f.get("name") ?? "") }, false);
              if (!r) return;
              if (typeof r.temporaryPassword === "string") setMade({ email, password: r.temporaryPassword }); else window.location.reload();
            }}>
              <input name="email" type="email" required placeholder="Email" className={field} />
              {isServerAdmin && <input name="name" maxLength={100} placeholder="Name (new login only)" className={field} />}
              <select name="groupId" required className={field}>{s.groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}</select>
              <button type="submit" disabled={busy} className={button}>Grant access</button>
            </form>
            <details className="text-sm text-slate-300" data-export-schedule={s.id}>
              <summary className="cursor-pointer text-slate-400">Export as a package for another server</summary>
              <form className="mt-2 flex flex-wrap gap-2" onSubmit={(e) => { const f = form(e); void exportSchedule(s.id, f); }}>
                <input name="passphrase" type="password" required minLength={12} autoComplete="new-password" placeholder="Passphrase (12 or more characters)" className={field} />
                <input name="again" type="password" required minLength={12} autoComplete="new-password" placeholder="The passphrase again" className={field} />
                <button type="submit" disabled={busy} className={button}>Download package</button>
              </form>
              <p className="mt-1 text-xs text-slate-500">The package holds the schedule and the names and emails of its people. It holds no passwords, two-factor secrets or mail password.</p>
            </details>
          </div>
        ))}
      </section>

      <section className="space-y-3" data-import>
        <h2 className="text-lg font-semibold text-slate-100">Import a schedule</h2>
        <p className="text-sm text-slate-400">A package exported on another server becomes a new schedule here. Nothing that exists is changed.</p>
        {imported ? (
          <div role="status" className="rounded border border-emerald-700 p-3 text-sm text-slate-200 space-y-2" data-imported>
            <p>Imported as /{imported.address}.</p>
            {imported.notLinked.length > 0 && (
              <>
                <p>These people were not given access:</p>
                <ul className="list-disc pl-5">
                  {imported.notLinked.map((n, i) => <li key={i}>{n.name} {n.email && <span className="text-slate-500">{n.email}</span>} · {n.reason}</li>)}
                </ul>
                <p className="text-slate-400">
                  To give one of them access, open the new schedule&apos;s <a className="underline" href={`${BASE_PATH}/${imported.address}/users`}>Users page</a> and
                  enter their email on their imported row: that links their login and keeps their staff record and history. (Granting access on this page
                  instead would give them a second, empty row.) A person with no login here needs one from a server administrator first.
                </p>
              </>
            )}
            <button type="button" className="underline" onClick={() => window.location.reload()}>Done</button>
          </div>
        ) : (
          <form ref={importForm} className="space-y-2" onSubmit={async (e) => {
            const f = form(e);
            const r = await upload(`/api/dir/schedules/import?companyId=${encodeURIComponent(String(f.get("companyId") ?? ""))}`, f);
            if (r) setImported(r as unknown as NonNullable<typeof imported>);
          }} data-import-form>
            <div className="flex flex-wrap gap-2">
              <select name="companyId" required className={field} onChange={() => setChecked(null)}>
                {overview.companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              <input name="file" type="file" required accept=".yosched-backup" className="text-sm text-slate-300" onChange={() => setChecked(null)} />
              <input name="passphrase" type="password" required autoComplete="off" placeholder="The package's passphrase" className={field} />
              <button type="button" disabled={busy} className={button} onClick={() => void checkImport()}>Check file</button>
            </div>
            {checked && (
              <p className="text-sm text-slate-300" data-import-checked>
                {checked.source.scheduleName} from {checked.source.companyName}: {checked.logins} people, {checked.matchedHere} of them with a login here.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <input name="name" required maxLength={80} placeholder="Name" className={field} />
              <input name="slug" required maxLength={63} pattern="[a-z0-9][a-z0-9-]*" placeholder="address" className={field} />
            </div>
            <label className="flex items-center gap-2 text-sm text-slate-300">
              <input name="withAccess" type="checkbox" value="true" />
              Give access to the people who already have a login here (the same email exactly)
            </label>
            <button type="submit" disabled={busy} className={button}>Import</button>
          </form>
        )}
      </section>
    </div>
  );
}
