"use client";

import { useState } from "react";
import { BASE_PATH } from "@/lib/base-path";
import { Button, buttonClass } from "@/components/ui/button";
import { ActionPanel, CheckField, Field, inputClass } from "@/components/ui/field";
import type { ManagedSchedule } from "@/lib/directory/manage-overview";
import { formOf, useDirRequest } from "../../use-dir-request";
import { COMPANIES_PATH, Crumbs, ErrorLine, ExportForm, FormButtons, NameAndAddress, Section } from "../../parts";

// Card #719: a schedule's page. Who has access (give or remove), and the actions on the schedule
// (rename, make a copy, export). Open goes into the schedule itself.

type Open = "grant" | "rename-schedule" | "copy-schedule" | "export-schedule" | null;

export function ScheduleView({ isServerAdmin, company, schedule, canOpen, canCopy, initialOpen = null }:
  { isServerAdmin: boolean; company: { id: string; slug: string; name: string }; schedule: ManagedSchedule; canOpen: boolean; canCopy: boolean; initialOpen?: string | null }) {
  const req = useDirRequest();
  const [open, setOpen] = useState<Open>(initialOpen as Open);
  const toggle = (o: Exclude<Open, null>) => { req.setError(null); setOpen(open === o ? null : o); };
  const close = () => setOpen(null);
  const [made, setMade] = useState<{ email: string; password: string } | null>(null);
  const s = schedule;
  const prefix = `${BASE_PATH}/${company.slug}/`;

  return (
    <div data-schedule={s.id}>
      <Crumbs items={[{ label: "Companies", href: COMPANIES_PATH }, { label: company.name, href: `${COMPANIES_PATH}/${company.id}` }, { label: s.name }]} />
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-slate-100">{s.name}</h1>
          <p className="mt-1 text-sm text-slate-400">Web address: {prefix}{s.slug}</p>
        </div>
        {canOpen && <a href={`${BASE_PATH}/${company.slug}/${s.slug}/`} className={buttonClass("primary")} data-open-schedule>Open schedule</a>}
      </div>
      <ErrorLine error={req.error} />
      {made && (
        <div role="status" className="mt-4 space-y-3 rounded-md border border-amber-600 p-4 text-sm text-amber-200" data-temp-password>
          <p>Login {made.email} was made. Its temporary password, shown only now: <code>{made.password}</code>. They choose their own at first sign-in.</p>
          <Button variant="primary" onClick={() => window.location.reload()}>Done</Button>
        </div>
      )}

      <Section title="People with access" data-access=""
        actions={<Button variant="primary" onClick={() => toggle("grant")} data-grant-open>+ Give someone access</Button>}>
        {open === "grant" && (
          <ActionPanel title="Give someone access">
            <form className="space-y-4" data-grant-form onSubmit={async (e) => {
              const f = formOf(e);
              const email = String(f.get("email") ?? "");
              const r = await req.post("/api/dir/access", { scheduleId: s.id, action: "grant", email, groupId: String(f.get("groupId") ?? ""), name: String(f.get("name") ?? "") }, false);
              if (!r) return;
              if (typeof r.temporaryPassword === "string") { setMade({ email, password: r.temporaryPassword }); setOpen(null); } else window.location.reload();
            }}>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Email"><input name="email" type="email" required className={inputClass} /></Field>
                <Field label="Group"><select name="groupId" required className={inputClass}>{s.groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}</select></Field>
                {isServerAdmin && <Field label="Name" hint="Only if this person has no login yet."><input name="name" maxLength={100} className={inputClass} /></Field>}
              </div>
              <FormButtons busy={req.busy} submit="Give access" onCancel={close} />
            </form>
          </ActionPanel>
        )}
        <div className="mt-4 overflow-x-auto rounded-lg border border-slate-700">
          {s.access.length ? (
            <table className="w-full border-collapse text-sm">
              <thead><tr className="border-b border-slate-700 text-left text-xs font-semibold text-slate-400">
                <th className="px-4 py-2.5">Name</th><th className="px-4 py-2.5">Email</th><th className="px-4 py-2.5">Group</th><th className="px-4 py-2.5"><span className="sr-only">Actions</span></th>
              </tr></thead>
              <tbody>
                {s.access.map((a) => (
                  <tr key={a.userId} className="border-t border-slate-800">
                    <td className={`px-4 py-2.5 ${a.isActive ? "text-slate-200" : "text-slate-500 line-through"}`}>{a.name}</td>
                    <td className="px-4 py-2.5 text-slate-400">{a.email}</td>
                    <td className="px-4 py-2.5 text-slate-300">{a.groupName}{!a.isActive && <span className="ml-2 text-xs text-slate-500">(no access)</span>}</td>
                    <td className="px-4 py-2.5 text-right">
                      {a.isActive && a.email && <Button size="small" variant="danger" disabled={req.busy} data-revoke={a.userId}
                        onClick={() => void req.post("/api/dir/access", { scheduleId: s.id, action: "revoke", email: a.email })}>Remove access</Button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <p className="px-4 py-3 text-sm text-slate-400">Nobody has access yet.</p>}
        </div>
      </Section>

      <Section title="Schedule" data-schedule-actions=""
        actions={<>
          <Button onClick={() => toggle("rename-schedule")} data-rename-schedule-open>Rename or change web address</Button>
          {canCopy && <Button onClick={() => toggle("copy-schedule")} data-copy-schedule-open>Make a copy</Button>}
          <Button onClick={() => toggle("export-schedule")} data-export-schedule-open>Export for another server</Button>
        </>}>
        {open === "rename-schedule" && (
          <ActionPanel title="Rename or change web address">
            <form className="space-y-4" data-rename-schedule-form onSubmit={(e) => { const f = formOf(e); void req.post("/api/dir/schedules", { scheduleId: s.id, name: String(f.get("name") ?? ""), slug: String(f.get("slug") ?? "") }, true, "PATCH"); }}>
              <NameAndAddress nameLabel="Schedule name" name={s.name} slug={s.slug} maxName={80} prefix={prefix} />
              <p className="text-sm text-slate-400">
                Old links and bookmarks keep working: they lead to the new address. Pages already open at the old address ask to be
                reloaded before they save anything. An address used before stays with this schedule.
              </p>
              <FormButtons busy={req.busy} submit="Save" onCancel={close} />
            </form>
          </ActionPanel>
        )}
        {canCopy && open === "copy-schedule" && (
          <ActionPanel title="Make a copy">
            <form className="space-y-4" data-copy-schedule-form onSubmit={(e) => {
              const f = formOf(e);
              void req.makeSchedule({ kind: "copy", body: { sourceScheduleId: s.id, name: String(f.get("name") ?? ""), slug: String(f.get("slug") ?? ""), withAccess: f.get("withAccess") === "true" } });
            }}>
              <p className="text-sm text-slate-400">A copy of {s.name} in {company.name}. The copy has its own backups: set up a backup key for it in its settings.</p>
              <NameAndAddress nameLabel="Name of the copy" maxName={80} prefix={prefix} />
              <CheckField name="withAccess">The same people have access to the copy</CheckField>
              <FormButtons busy={req.busy} submit="Make the copy" onCancel={close} />
            </form>
          </ActionPanel>
        )}
        {open === "export-schedule" && (
          <ExportForm req={req} title="Export for another server" submit="Download package" onCancel={close} data-export-schedule-form=""
            help="The package holds the schedule and the names and emails of its people. It holds no passwords, two-factor secrets or mail password."
            onExport={(f) => void req.download("/api/dir/schedules/export", { scheduleId: s.id }, f, "YoSched schedule.yosched-backup")} />
        )}
      </Section>
    </div>
  );
}
