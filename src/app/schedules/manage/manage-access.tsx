"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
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

  async function post(path: string, body: Record<string, unknown>, reload = true, method: "POST" | "PATCH" | "DELETE" = "POST"): Promise<Record<string, unknown> | null> {
    if (busy) return null;
    setBusy(true); setError(null);
    try {
      const res = await fetch(`${BASE_PATH}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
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

  /** Download a package (a schedule's, or card #612 S5b a whole company's) after the passphrase was typed twice. */
  async function download(path: string, body: Record<string, unknown>, f: FormData, fallbackName: string) {
    const passphrase = String(f.get("passphrase") ?? "");
    if (passphrase !== String(f.get("again") ?? "")) { setError("The two passphrases are not the same."); return; }
    if (busy) return;
    setBusy(true); setError(null);
    try {
      const res = await fetch(`${BASE_PATH}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, passphrase }) });
      if (!mounted.current) return;
      if (!res.ok) { const j = await res.json().catch(() => ({})) as { error?: unknown }; if (mounted.current) setError(typeof j.error === "string" ? j.error : "That didn't work. Try again."); return; }
      const blob = await res.blob();
      if (!mounted.current) return;
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? fallbackName;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob); a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    } catch {
      if (mounted.current) setError("The server couldn't be reached. Try again.");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  const exportSchedule = (scheduleId: string, f: FormData) => download("/api/dir/schedules/export", { scheduleId }, f, "YoSched schedule.yosched-backup");
  const exportCompany = (companyId: string, f: FormData) => download("/api/dir/companies/export", { companyId }, f, "YoSched company.yosched-backup");

  // Card #612 S5b: company packages (server administrators import them).
  type Person = { email: string | null; name: string; reason: string };
  const [companyChecked, setCompanyChecked] = useState<{ company: { slug: string; name: string }; schedules: { slug: string; name: string }[]; logins: number; matchedHere: number;
    companyAdmins: number; companyAdminsMatchedHere: number } | null>(null);
  const [companyImported, setCompanyImported] = useState<{ slug: string; schedules: { slug: string; address: string }[]; notLinked: Person[]; adminsNotLinked: Person[] } | null>(null);
  const companyImportForm = useRef<HTMLFormElement>(null);

  /** Check the chosen company file; fill in the name and address from it, unless the file was changed meanwhile. */
  async function checkCompanyImport() {
    const el = companyImportForm.current;
    if (!el) return;
    const f = new FormData(el);
    const file = f.get("file");
    const r = await upload("/api/dir/companies/import/check", f);
    if (!r || !companyImportForm.current) return;
    const now = (companyImportForm.current.elements.namedItem("file") as HTMLInputElement | null)?.files?.[0];
    if (now !== file) return;
    const c = r as unknown as NonNullable<typeof companyChecked>;
    setCompanyChecked(c);
    const name = companyImportForm.current.elements.namedItem("name") as HTMLInputElement | null;
    const slug = companyImportForm.current.elements.namedItem("slug") as HTMLInputElement | null;
    if (name && !name.value) name.value = c.company.name;
    if (slug && !slug.value) slug.value = c.company.slug;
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

  // Card #686: rebuild, from a logins backup, the companies and schedules this server doesn't have.
  type Rebuilt = { companies: number; schedules: number; skipped: { kind: string; id: string; name: string; reason: string }[]; skippedAddresses: number;
    done: string[]; unfinished: string[]; error?: string };
  const [rebuilt, setRebuilt] = useState<Rebuilt | null>(null);
  const router = useRouter(); // card #694: re-read the page's data (the unfinished list) after a rebuild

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
            {isServerAdmin && (
              <details className="text-sm text-slate-300" data-rename-company={c.id}>
                <summary className="cursor-pointer text-slate-400">Rename the company or change its address</summary>
                <form className="mt-2 flex flex-wrap gap-2" onSubmit={(e) => { const f = form(e); void post("/api/dir/companies", { companyId: c.id, name: String(f.get("name") ?? ""), slug: String(f.get("slug") ?? "") }, true, "PATCH"); }}>
                  <input name="name" required maxLength={100} defaultValue={c.name} aria-label="Company name" className={field} />
                  <input name="slug" required maxLength={63} pattern="[a-z0-9][a-z0-9-]*" defaultValue={c.slug} aria-label="Company address" className={field} />
                  <button type="submit" disabled={busy} className={button}>Save</button>
                </form>
                <p className="mt-1 text-xs text-slate-500">
                  The address is the first part of every schedule address in this company. Old links and bookmarks keep working: they
                  lead to the new address. An address used before stays with this company and can&apos;t be given to another one.
                </p>
              </details>
            )}
            <details className="text-sm text-slate-300" data-export-company={c.id}>
              <summary className="cursor-pointer text-slate-400">Export the whole company for another server</summary>
              <form className="mt-2 flex flex-wrap gap-2" onSubmit={(e) => { const f = form(e); void exportCompany(c.id, f); }}>
                <input name="passphrase" type="password" required minLength={12} autoComplete="new-password" placeholder="Passphrase (12 or more characters)" className={field} />
                <input name="again" type="password" required minLength={12} autoComplete="new-password" placeholder="The passphrase again" className={field} />
                <button type="submit" disabled={busy} className={button}>Download company package</button>
              </form>
              <p className="mt-1 text-xs text-slate-500">
                One file with every schedule of the company and its company administrators. You need to be able to back up every one of its schedules.
                Each schedule is read in turn, not all at one moment. The file holds no passwords, two-factor secrets or mail password.
              </p>
            </details>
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
            <details className="text-sm text-slate-300" data-rename-schedule={s.id}>
              <summary className="cursor-pointer text-slate-400">Rename the schedule or change its address</summary>
              <form className="mt-2 flex flex-wrap gap-2" onSubmit={(e) => { const f = form(e); void post("/api/dir/schedules", { scheduleId: s.id, name: String(f.get("name") ?? ""), slug: String(f.get("slug") ?? "") }, true, "PATCH"); }}>
                <input name="name" required maxLength={80} defaultValue={s.name} aria-label="Schedule name" className={field} />
                <input name="slug" required maxLength={63} pattern="[a-z0-9][a-z0-9-]*" defaultValue={s.slug} aria-label="Schedule address" className={field} />
                <button type="submit" disabled={busy} className={button}>Save</button>
              </form>
              <p className="mt-1 text-xs text-slate-500">
                Old links and bookmarks keep working: they lead to the new address. Pages already open at the old address ask to be
                reloaded before they save anything. An address used before stays with this schedule.
              </p>
            </details>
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

      {isServerAdmin && (
        <section className="space-y-3" data-rebuild>
          <h2 className="text-lg font-semibold text-slate-100">Rebuild from a logins backup</h2>
          <p className="text-sm text-slate-400">
            Makes again the companies and schedules a logins backup lists that this server doesn&apos;t have, with the same names and addresses
            (old addresses still lead to them). Each schedule is made empty, with you in its Admin group: then open it and restore its own
            backup on its Backup page. Nothing that exists here is changed, and no login is changed.
          </p>
          {rebuilt ? (
            <div role="status" className="rounded border border-emerald-700 p-3 text-sm text-slate-200 space-y-2" data-rebuilt>
              <p>{rebuilt.companies} companies and {rebuilt.schedules} schedules made again; {rebuilt.done.length} schedules ready for their backups.</p>
              {rebuilt.error && (
                <p className="text-red-400">
                  {rebuilt.unfinished.length} schedules were not finished ({rebuilt.error}). They are listed below: finish or remove each one.
                </p>
              )}
              {rebuilt.skipped.length > 0 && (
                <>
                  <p>Not made again:</p>
                  <ul className="list-disc pl-5">{rebuilt.skipped.map((x) => <li key={`${x.kind}:${x.id}`}>{x.name} · {x.reason}</li>)}</ul>
                </>
              )}
              {rebuilt.skippedAddresses > 0 && <p>{rebuilt.skippedAddresses} old addresses are used here by another company or schedule, so they stay with that one.</p>}
              <button type="button" className="underline" onClick={() => window.location.reload()}>Done</button>
            </div>
          ) : (
            <form className="flex flex-wrap gap-2" onSubmit={async (e) => {
              const f = form(e);
              const r = await upload("/api/dir/rebuild", f);
              if (r) { setRebuilt(r as unknown as Rebuilt); router.refresh(); }
            }} data-rebuild-form>
              <input name="file" type="file" required accept=".yosched-backup" aria-label="Logins backup file" className="text-sm text-slate-300" />
              <input name="passphrase" type="password" required autoComplete="off" placeholder="The backup's passphrase" className={field} />
              <label className="text-sm text-slate-400">Key file (automatic backups only)
                <input name="keyfile" type="file" className="ml-2 text-sm text-slate-300" />
              </label>
              <button type="submit" disabled={busy} className={button}>Rebuild</button>
            </form>
          )}
          {overview.rebuilding.length > 0 && (
            <div className="space-y-2">
              <p className="text-sm text-slate-300">Schedules a rebuild did not finish (their addresses stay reserved until you finish or remove them):</p>
              <ul className="text-sm text-slate-300">
                {overview.rebuilding.map((s) => (
                  <li key={s.id} className="flex items-center justify-between" data-rebuilding={s.id}>
                    <span>{s.name} <span className="text-slate-500">{s.companyName} /{s.slug}</span></span>
                    <span className="flex gap-3">
                      <button type="button" disabled={busy} className="text-blue-400 hover:underline"
                        onClick={() => void post(`/api/dir/rebuild/${encodeURIComponent(s.id)}/resume`, {})}>Finish</button>
                      <button type="button" disabled={busy} className="text-red-400 hover:underline"
                        onClick={() => { if (window.confirm(`Remove the unfinished schedule ${s.name}? Its address becomes free again.`)) void post(`/api/dir/rebuild/${encodeURIComponent(s.id)}`, {}, true, "DELETE"); }}>Remove</button>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      {isServerAdmin && (
        <section className="space-y-3" data-import-company>
          <h2 className="text-lg font-semibold text-slate-100">Import a company</h2>
          <p className="text-sm text-slate-400">
            A company package exported on another server becomes a new company here, with all its schedules, or nothing at all if any part fails.
            Nothing that exists is changed. While it runs, no other schedule can be made on this server.
          </p>
          {companyImported ? (
            <div role="status" className="rounded border border-emerald-700 p-3 text-sm text-slate-200 space-y-2" data-company-imported>
              <p>Imported as the company /{companyImported.slug}, with these schedules:</p>
              <ul className="list-disc pl-5">
                {companyImported.schedules.map((x) => <li key={x.address}><a className="underline" href={`${BASE_PATH}/${x.address}`}>/{x.address}</a></li>)}
              </ul>
              {companyImported.adminsNotLinked.length > 0 && (
                <>
                  <p>These company administrators were not made administrators here:</p>
                  <ul className="list-disc pl-5">
                    {companyImported.adminsNotLinked.map((n, i) => <li key={i}>{n.name} {n.email && <span className="text-slate-500">{n.email}</span>} · {n.reason}</li>)}
                  </ul>
                </>
              )}
              {companyImported.notLinked.length > 0 && (
                <>
                  <p>These people were not given access:</p>
                  <ul className="list-disc pl-5">
                    {companyImported.notLinked.map((n, i) => <li key={i}>{n.name} {n.email && <span className="text-slate-500">{n.email}</span>} · {n.reason}</li>)}
                  </ul>
                  <p className="text-slate-400">
                    To give one of them access, open that schedule&apos;s Users page (its address, then /users) and enter their email on their imported row: that links
                    their login and keeps their staff record and history. (Granting access on this page instead would give them a second, empty row.) A person with no
                    login here needs one from a server administrator first.
                  </p>
                </>
              )}
              <button type="button" className="underline" onClick={() => window.location.reload()}>Done</button>
            </div>
          ) : (
            <form ref={companyImportForm} className="space-y-2" onSubmit={async (e) => {
              const f = form(e);
              const r = await upload("/api/dir/companies/import", f);
              if (r) setCompanyImported(r as unknown as NonNullable<typeof companyImported>);
            }} data-import-company-form>
              <div className="flex flex-wrap gap-2">
                <input name="file" type="file" required accept=".yosched-backup" className="text-sm text-slate-300" onChange={() => setCompanyChecked(null)} />
                <input name="passphrase" type="password" required autoComplete="off" placeholder="The package's passphrase" className={field} />
                <button type="button" disabled={busy} className={button} onClick={() => void checkCompanyImport()}>Check file</button>
              </div>
              {companyChecked && (
                <div className="text-sm text-slate-300" data-import-company-checked>
                  <p>{companyChecked.company.name}: {companyChecked.schedules.length} schedules, {companyChecked.logins} people ({companyChecked.matchedHere} with a login here),
                    {" "}{companyChecked.companyAdmins} company administrators ({companyChecked.companyAdminsMatchedHere} with a login here).</p>
                  <ul className="list-disc pl-5">{companyChecked.schedules.map((x) => <li key={x.slug}>{x.name} <span className="text-slate-500">/{x.slug}</span></li>)}</ul>
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <input name="name" required maxLength={100} placeholder="Company name" className={field} />
                <input name="slug" required maxLength={63} pattern="[a-z0-9][a-z0-9-]*" placeholder="address" className={field} />
              </div>
              <label className="flex items-center gap-2 text-sm text-slate-300">
                <input name="withAccess" type="checkbox" value="true" />
                Give access, and the company administrator role, to the people who already have a login here (the same email exactly)
              </label>
              <button type="submit" disabled={busy} className={button}>Import company</button>
            </form>
          )}
        </section>
      )}
    </div>
  );
}
