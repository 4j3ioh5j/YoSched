"use client";

import { useEffect, useRef, useState } from "react";
import { BASE_PATH } from "@/lib/base-path";
import { submitScheduleForm } from "@/lib/schedule-admin-client";

// Card #612 S3b/S4: server administrators (S4: and company administrators, in their companies) make a new schedule in an existing company, or copy one they
// can back up (with or without who has access). One request at a time; success loads the new schedule.

type Company = { id: string; name: string };
type Source = { id: string; name: string };

const field = "w-full rounded border border-slate-600 bg-slate-900 px-2 py-1 text-slate-100";

export function ScheduleAdmin({ companies, copyable }: { companies: Company[]; copyable: Source[] }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  async function run(form: Parameters<typeof submitScheduleForm>[1]) {
    if (busy) return;
    setBusy(true); setError(null);
    const r = await submitScheduleForm(BASE_PATH, form, (u, i) => fetch(u, i));
    if (!mounted.current) return; // the page went away: nothing to show
    if (r.ok) { window.location.href = r.href; return; }
    setError(r.error); setBusy(false);
  }

  return (
    <section className="space-y-6 border-t border-slate-800 pt-6" data-schedule-admin>
      <h2 className="text-lg font-semibold text-slate-100">Make or copy a schedule</h2>
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
      <form className="space-y-2" onSubmit={(e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        void run({ kind: "new", body: { companyId: String(f.get("companyId") ?? ""), name: String(f.get("name") ?? ""), slug: String(f.get("slug") ?? "") } });
      }}>
        <h3 className="font-medium text-slate-200">New schedule</h3>
        <label className="block text-sm text-slate-400">Company
          <select name="companyId" className={field} required>{companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
        </label>
        <label className="block text-sm text-slate-400">Name<input name="name" className={field} maxLength={80} required /></label>
        <label className="block text-sm text-slate-400">Address<input name="slug" className={field} maxLength={63} pattern="[a-z0-9][a-z0-9-]*" required /></label>
        <button type="submit" disabled={busy} className="rounded bg-blue-600 px-3 py-1 text-white disabled:opacity-50">{busy ? "Working…" : "Make schedule"}</button>
      </form>
      {copyable.length > 0 && (
        <form className="space-y-2" onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          void run({ kind: "copy", body: { sourceScheduleId: String(f.get("source") ?? ""), name: String(f.get("name") ?? ""), slug: String(f.get("slug") ?? ""), withAccess: f.get("withAccess") === "on" } });
        }}>
          <h3 className="font-medium text-slate-200">Copy a schedule</h3>
          <p className="text-xs text-slate-500">The copy has its own backups: set up a backup key for it in its settings.</p>
          <label className="block text-sm text-slate-400">Schedule to copy
            <select name="source" className={field} required>{copyable.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
          </label>
          <label className="block text-sm text-slate-400">Name<input name="name" className={field} maxLength={80} required /></label>
          <label className="block text-sm text-slate-400">Address<input name="slug" className={field} maxLength={63} pattern="[a-z0-9][a-z0-9-]*" required /></label>
          <label className="flex items-center gap-2 text-sm text-slate-300"><input type="checkbox" name="withAccess" /> The same people have access to the copy</label>
          <button type="submit" disabled={busy} className="rounded bg-blue-600 px-3 py-1 text-white disabled:opacity-50">{busy ? "Working…" : "Copy schedule"}</button>
        </form>
      )}
    </section>
  );
}
