"use client";

import { useRef, useState } from "react";
import { BASE_PATH } from "@/lib/base-path";
import { Button } from "@/components/ui/button";
import { ActionPanel, CheckField, Field, FileField, inputClass } from "@/components/ui/field";
import { formOf, useDirRequest } from "../use-dir-request";
import { COMPANIES_PATH, Crumbs, ErrorLine, ExportForm, FormButtons, LinkList, NameAndAddress, Section } from "../parts";

// Card #719: a company's page. Its schedules (each opens its own page), New schedule and Import a
// schedule, its administrators, and the actions on the company itself (rename, export).

type Open = "new-schedule" | "import-schedule" | "rename-company" | "export-company" | null;
export type CompanyScheduleRow = { id: string; slug: string; name: string; people: number };
export type CompanyAdmin = { loginId: string; email: string | null; name: string };

export function CompanyView({ isServerAdmin, company, admins, schedules, initialOpen = null }:
  { isServerAdmin: boolean; company: { id: string; slug: string; name: string }; admins: CompanyAdmin[]; schedules: CompanyScheduleRow[]; initialOpen?: string | null }) {
  const req = useDirRequest();
  const [open, setOpen] = useState<Open>(initialOpen as Open);
  // Opening, switching or closing a panel drops the last "Check file" result, so a reopened box starts fresh.
  const show = (o: Open) => { setChecked(null); setOpen(o); };
  const toggle = (o: Exclude<Open, null>) => { req.setError(null); show(open === o ? null : o); };
  const close = () => show(null);

  // Card #612 S5a: import a schedule package into this company.
  const [checked, setChecked] = useState<{ source: { companyName: string; scheduleName: string; scheduleSlug: string }; logins: number; matchedHere: number } | null>(null);
  const [imported, setImported] = useState<{ address: string; notLinked: { email: string | null; name: string; reason: string }[] } | null>(null);
  const importForm = useRef<HTMLFormElement>(null);
  const importPath = (p: string) => `${p}?companyId=${encodeURIComponent(company.id)}`;

  /** Check the chosen file; fill in the name and address from it, unless the file was changed meanwhile. */
  async function checkImport() {
    const el = importForm.current;
    if (!el) return;
    const f = new FormData(el);
    const file = f.get("file");
    const r = await req.upload(importPath("/api/dir/schedules/import/check"), f);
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
    <div data-company={company.id}>
      <Crumbs items={[{ label: "Companies", href: COMPANIES_PATH }, { label: company.name }]} />
      <h1 className="text-2xl font-semibold text-slate-100">{company.name}</h1>
      <p className="mt-1 text-sm text-slate-400">Web address: {BASE_PATH}/{company.slug}</p>
      <ErrorLine error={req.error} />

      <Section title="Schedules" data-schedules=""
        actions={<>
          <Button variant="primary" onClick={() => toggle("new-schedule")} data-new-schedule-open>+ New schedule</Button>
          <Button onClick={() => toggle("import-schedule")} data-import-schedule-open>Import a schedule</Button>
        </>}>
        {open === "new-schedule" && (
          <ActionPanel title="New schedule">
            <form className="space-y-4" data-new-schedule-form onSubmit={(e) => {
              const f = formOf(e);
              void req.makeSchedule({ kind: "new", body: { companyId: company.id, name: String(f.get("name") ?? ""), slug: String(f.get("slug") ?? "") } });
            }}>
              <p className="text-sm text-slate-400">A new, empty schedule in {company.name}.</p>
              <NameAndAddress nameLabel="Schedule name" maxName={80} prefix={`${BASE_PATH}/${company.slug}/`} />
              <FormButtons busy={req.busy} submit="Make schedule" onCancel={close} />
            </form>
          </ActionPanel>
        )}
        {open === "import-schedule" && (
          <ActionPanel title="Import a schedule">
            <p className="text-sm text-slate-400">A package exported on another server becomes a new schedule in {company.name}. Nothing that exists is changed.</p>
            {imported ? (
              <div role="status" className="space-y-2 rounded-md border border-emerald-700 p-4 text-sm text-slate-200" data-imported>
                <p>Imported as /{imported.address}.</p>
                {imported.notLinked.length > 0 && (
                  <>
                    <p>These people were not given access:</p>
                    <ul className="list-disc pl-5">
                      {imported.notLinked.map((n, i) => <li key={i}>{n.name} {n.email && <span className="text-slate-500">{n.email}</span>} · {n.reason}</li>)}
                    </ul>
                    <p className="text-slate-400">
                      To give one of them access, open the new schedule&apos;s <a className="text-sky-400 hover:underline" href={`${BASE_PATH}/${imported.address}/users`}>Users page</a> and
                      enter their email on their imported row: that links their login and keeps their staff record and history. (Granting access on this page
                      instead would give them a second, empty row.) A person with no login here needs one from a server administrator first.
                    </p>
                  </>
                )}
                <Button variant="primary" onClick={() => window.location.reload()}>Done</Button>
              </div>
            ) : (
              <form ref={importForm} className="space-y-4" data-import-schedule-form onSubmit={async (e) => {
                const f = formOf(e);
                const r = await req.upload(importPath("/api/dir/schedules/import"), f);
                if (r) setImported(r as unknown as NonNullable<typeof imported>);
              }}>
                <FileField label="Package file" name="file" accept=".yosched-backup" required onChange={() => setChecked(null)} />
                <Field label="Package passphrase"><input name="passphrase" type="password" required autoComplete="off" className={inputClass} /></Field>
                <div><Button disabled={req.busy} onClick={() => void checkImport()}>Check file</Button></div>
                {checked && (
                  <p className="text-sm text-slate-300" data-import-checked>
                    {checked.source.scheduleName} from {checked.source.companyName}: {checked.logins} people, {checked.matchedHere} of them with a login here.
                  </p>
                )}
                <NameAndAddress nameLabel="Schedule name" maxName={80} prefix={`${BASE_PATH}/${company.slug}/`} />
                <CheckField name="withAccess">Give access to the people who already have a login here (the same email exactly)</CheckField>
                <FormButtons busy={req.busy} submit="Import" onCancel={close} />
              </form>
            )}
          </ActionPanel>
        )}
        <div className="mt-4">
          <LinkList empty="No schedules in this company yet."
            rows={schedules.map((s) => ({ key: s.id, href: `${COMPANIES_PATH}/${company.id}/${s.id}`, name: s.name,
              meta: `${s.slug} · ${s.people === 1 ? "1 person has" : `${s.people} people have`} access` }))} />
        </div>
      </Section>

      <Section title="Administrators" help="They can make schedules in this company and choose who has access to them." data-admins="">
        {admins.length ? (
          <ul className="divide-y divide-slate-700 rounded-lg border border-slate-700">
            {admins.map((a) => (
              <li key={a.loginId} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm text-slate-200">
                <span>{a.name} {a.email && <span className="ml-2 text-slate-400">{a.email}</span>}</span>
                {isServerAdmin && <Button size="small" variant="danger" disabled={req.busy} data-remove-admin={a.loginId}
                  onClick={() => void req.post("/api/dir/companies/admins", { action: "remove", companyId: company.id, loginId: a.loginId })}>Remove</Button>}
              </li>
            ))}
          </ul>
        ) : <p className="rounded-lg border border-slate-700 px-4 py-3 text-sm text-slate-400">No company administrators.</p>}
        {isServerAdmin && (
          <form className="mt-4 flex max-w-xl flex-wrap items-end gap-3" data-add-admin onSubmit={(e) => { const f = formOf(e); void req.post("/api/dir/companies/admins", { companyId: company.id, email: String(f.get("email") ?? "") }); }}>
            <div className="min-w-[16rem] flex-1">
              <Field label="Add an administrator (email of someone who already has a login)"><input name="email" type="email" required className={inputClass} /></Field>
            </div>
            <Button type="submit" variant="primary" disabled={req.busy}>Add</Button>
          </form>
        )}
      </Section>

      <Section title="Company" data-company-actions=""
        actions={<>
          {isServerAdmin && <Button onClick={() => toggle("rename-company")} data-rename-company-open>Rename or change web address</Button>}
          <Button onClick={() => toggle("export-company")} data-export-company-open>Export for another server</Button>
        </>}>
        {isServerAdmin && open === "rename-company" && (
          <ActionPanel title="Rename or change web address">
            <form className="space-y-4" data-rename-company-form onSubmit={(e) => { const f = formOf(e); void req.post("/api/dir/companies", { companyId: company.id, name: String(f.get("name") ?? ""), slug: String(f.get("slug") ?? "") }, true, "PATCH"); }}>
              <NameAndAddress nameLabel="Company name" name={company.name} slug={company.slug} maxName={100} prefix={`${BASE_PATH}/`} />
              <p className="text-sm text-slate-400">
                The address is the first part of every schedule address in this company. Old links and bookmarks keep working: they
                lead to the new address. An address used before stays with this company and can&apos;t be given to another one.
              </p>
              <FormButtons busy={req.busy} submit="Save" onCancel={close} />
            </form>
          </ActionPanel>
        )}
        {open === "export-company" && (
          <ExportForm req={req} title="Export for another server" submit="Download company package" onCancel={close} data-export-company-form=""
            help="One file with every schedule of the company and its company administrators. You need to be able to back up every one of its schedules. Each schedule is read in turn, not all at one moment. The file holds no passwords, two-factor secrets or mail password."
            onExport={(f) => void req.download("/api/dir/companies/export", { companyId: company.id }, f, "YoSched company.yosched-backup")} />
        )}
      </Section>
    </div>
  );
}
