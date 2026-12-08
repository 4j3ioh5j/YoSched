"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { BASE_PATH } from "@/lib/base-path";
import { Button, buttonClass } from "@/components/ui/button";
import { ActionPanel, CheckField, Field, FileField, inputClass } from "@/components/ui/field";
import { KeptHereList, reAddedLine, SignInsChoice, type SignIns } from "@/app/admin/company-import-signins";
import type { DeletedItem, ErasedItem, RebuildingSchedule } from "@/lib/directory/manage-overview";
import { createRequestGuard } from "@/lib/request-guard";
import { eraseBody, eraseKey, eraseRoute, formatWhen, loadPreviewFor, rememberErased, takeErased, type EraseLoad } from "./deleting";
import { ErasedLine, ErasePanel } from "./erase-panel";
import { formOf, useDirRequest } from "./use-dir-request";
import { SavedBackupsPanel, savedBackupsKey } from "./saved-backups";
import { ErrorLine, FormButtons, NameAndAddress, Section, ShortList, plural, type ListRow } from "./parts";
import { AddServerPanel, OTHER_SERVERS_HELP } from "./other-servers";
import { ALL_COMPANIES_HREF, ALL_SERVERS_HREF, THIS_SERVER_HREF, companyRows, type CompanyListRow } from "./list-rows";

// Card #719: the companies page. The list of companies (each opens its own page) and the actions
// about companies in general: New company, and the server tools (import a company, rebuild from a
// logins backup and its unfinished schedules), for server administrators only. Card #719 2a: the
// Deleted list with Restore, for server administrators only. Card #719 2b: Erase for good on each
// row of the Deleted list (one panel at a time). Card #727: Saved backups on each deleted schedule (and
// each schedule of a deleted company) and on the Erased list, to download the files the server kept.
// Card #733: two pages share it. /admin (view "admin"): the companies, New company, the Deleted list
// and a Server maintenance button. /admin/server (view "server", server administrators only): the
// server tools and the Erased list. Card #613: on /admin, a Servers section (server administrators only)
// above the Companies section, built the same way; Server maintenance moved into it. /admin/server's own
// title and crumbs are its header (server-header.tsx).

export type { CompanyListRow };
type Open = "add-server" | "new-company" | "import-company" | "rebuild" | `erase:${string}` | `backups:${string}` | null;
type Person = { email: string | null; name: string; reason: string };
type Rebuilt = { companies: number; schedules: number; skipped: { kind: string; id: string; name: string; reason: string }[]; skippedAddresses: number;
  /** Card #719 2b (shown since card #727); an older server's answer has neither. */
  reserved?: number; erasedInFileKeptHere?: number;
  done: string[]; unfinished: string[]; error?: string };

/** What a rebuild made, skipped and kept reserved. */
export function RebuildResult({ rebuilt }: { rebuilt: Rebuilt }) {
  return (
    <>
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
      {(rebuilt.reserved ?? 0) > 0 && <p data-rebuilt-reserved="">Addresses kept reserved for {rebuilt.reserved} erased companies or schedules.</p>}
      {(rebuilt.erasedInFileKeptHere ?? 0) > 0 && <p data-rebuilt-kept="">Erased in the file but still here, left as they are: {rebuilt.erasedInFileKeptHere}.</p>}
    </>
  );
}

export function CompaniesView({ view = "admin", isServerAdmin, servers = [], companies, rebuilding, deleted = [], erased = [], zone = "UTC", initialOpen = null }:
  { view?: "admin" | "server"; isServerAdmin: boolean;
    /** Card #613: the Servers list (server administrators only): this server's row, then (slice 2) the others. */
    servers?: ListRow[];
    companies: CompanyListRow[]; rebuilding: RebuildingSchedule[]; deleted?: DeletedItem[]; erased?: ErasedItem[];
    /** The time zone the Deleted list's times are shown in. */
    zone?: string; initialOpen?: string | null }) {
  const req = useDirRequest();
  const router = useRouter(); // card #694: re-read the page's data (the unfinished list) after a rebuild
  const [open, setOpen] = useState<Open>(initialOpen as Open);
  // Opening, switching or closing a panel drops the last "Check file" result, so a reopened box starts fresh,
  // and the last Erase panel's preview and error: a late answer for that panel is ignored (eraseGuard).
  const show = (o: Open) => { setCompanyChecked(null); eraseGuard.invalidate(o); setPreview(null); setEraseError(null); setOpen(o); };

  // Card #719 2a: Restore. Its answer belongs to the row that sent it: an error shows next to that
  // row only, and only if no newer Restore started since.
  const [restoreGuard] = useState(createRequestGuard);
  const [rowError, setRowError] = useState<{ key: string; error: string } | null>(null);
  async function restore(d: DeletedItem) {
    const key = `${d.kind}:${d.id}`;
    restoreGuard.invalidate(key); setRowError(null);
    const t = restoreGuard.begin();
    const r = await req.send(d.kind === "company" ? "/api/dir/companies/restore" : "/api/dir/schedules/restore",
      d.kind === "company" ? { companyId: d.id } : { scheduleId: d.id }, "POST");
    if (!r) return;
    if (r.ok) { window.location.reload(); return; }
    if (restoreGuard.isCurrent(t)) setRowError({ key, error: r.error });
  }
  const toggle = (o: Exclude<Open, null>) => { req.setError(null); show(open === o ? null : o); };

  // Card #719 2b: Erase for good. The open row's panel reads what erasing does (the preview); its
  // answer, and the erase's own error, are shown only while that row's panel is still the open one.
  const [eraseGuard] = useState(createRequestGuard);
  const [preview, setPreview] = useState<EraseLoad | null>(null);
  const [eraseError, setEraseError] = useState<string | null>(null);
  const eraseTarget = deleted.find((d) => eraseKey(d) === open) ?? null;
  useEffect(() => {
    if (eraseTarget) void loadPreviewFor(eraseTarget, eraseGuard, (u, i) => fetch(u, i), setPreview);
  }, [eraseTarget, eraseGuard]);
  async function erase(d: DeletedItem, name: string, confirmName: string) {
    if (open !== eraseKey(d)) return;
    setEraseError(null);
    const t = eraseGuard.begin();
    const r = await req.send(eraseRoute(d), eraseBody(d, confirmName), "POST");
    if (!r) return;
    if (r.ok) { rememberErased(() => window.sessionStorage, name); window.location.reload(); return; }
    if (eraseGuard.isCurrent(t)) setEraseError(r.error);
  }
  // After the reload: "<name> was erased." once.
  const [erasedName, setErasedName] = useState<string | null>(null);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- storage is read after mount, never during render (as card #343)
    setErasedName(takeErased(() => window.sessionStorage));
  }, []);

  // Card #612 S5b: company packages.
  const [companyChecked, setCompanyChecked] = useState<{ company: { slug: string; name: string }; schedules: { slug: string; name: string }[]; logins: number; matchedHere: number;
    companyAdmins: number; companyAdminsMatchedHere: number; createdAt: string;
    // Card #753 D1: where the file came from, and whether it can re-add people.
    packageFormat: number; server: { id: string; name: string } | null; sameServer: boolean; signInDetails: boolean;
    companyHere: { slug: string; name: string } | null; reAddable: number;
    // Card #613 3b: the people whose email already signs in here.
    keptHere: { email: string; name: string }[] } | null>(null);
  const [companyImported, setCompanyImported] = useState<{ slug: string; schedules: { slug: string; address: string }[]; notLinked: Person[]; adminsNotLinked: Person[];
    reAdded?: { email: string; name: string }[];
    // Card #613 3b: who keeps this server's password, and how the re-added people got their sign-ins.
    keptHere?: { email: string; name: string }[]; signIns?: SignIns } | null>(null);
  const companyImportForm = useRef<HTMLFormElement>(null);
  const [rebuilt, setRebuilt] = useState<Rebuilt | null>(null);

  /** Check the chosen company file; fill in the name and address from it, unless the file was changed meanwhile. */
  async function checkCompanyImport() {
    const el = companyImportForm.current;
    if (!el) return;
    const f = new FormData(el);
    const file = f.get("file");
    const r = await req.upload("/api/dir/companies/import/check", f);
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

  return (
    <div data-companies data-admin-view={view}>
      {view === "admin" && (
        <>
          <h1 className="text-2xl font-semibold text-slate-100">Admin</h1>
          <p className="mt-1 text-sm text-slate-400">{isServerAdmin ? "This server and its companies." : "The companies you manage."}</p>
        </>
      )}
      <ErrorLine error={req.error} />
      <ErasedLine name={erasedName} />

      {view === "admin" && isServerAdmin && (
        <Section title="Servers" help={OTHER_SERVERS_HELP} data-servers-section=""
          actions={<>
            <Button variant="primary" onClick={() => toggle("add-server")} data-add-server-open="">Add server</Button>
            <a href={`${BASE_PATH}${THIS_SERVER_HREF}`} className={buttonClass("secondary")} data-server-maintenance-link="">Server maintenance</a>
          </>}>
          {open === "add-server" && <div className="mb-6"><AddServerPanel req={req} onCancel={() => show(null)} /></div>}
          <ShortList rows={servers} empty="No servers." pick="Open a server…" all={{ href: ALL_SERVERS_HREF, label: "All servers" }} />
        </Section>
      )}

      {view === "admin" && (
        <Section title="Companies" help="Click a company to see its schedules." data-companies-section=""
          actions={isServerAdmin ? <Button variant="primary" onClick={() => toggle("new-company")} data-new-company-open>+ New company</Button> : undefined}>
          {isServerAdmin && open === "new-company" && (
            <ActionPanel title="New company">
              <form className="space-y-4" data-new-company-form onSubmit={(e) => { const f = formOf(e); void req.post("/api/dir/companies", { name: String(f.get("name") ?? ""), slug: String(f.get("slug") ?? "") }); }}>
                <NameAndAddress nameLabel="Company name" maxName={100} prefix={`${BASE_PATH}/`} />
                <FormButtons busy={req.busy} submit="Make company" onCancel={() => show(null)} />
              </form>
            </ActionPanel>
          )}
          <div className={isServerAdmin && open === "new-company" ? "mt-6" : ""}>
            <ShortList rows={companyRows(companies)} empty="No companies yet." pick="Open a company…" all={{ href: ALL_COMPANIES_HREF, label: "All companies" }} />
          </div>
        </Section>
      )}

      {view === "admin" && isServerAdmin && deleted.length > 0 && (
        <Section title={`Deleted (${deleted.length})`} data-deleted-list=""
          help="Nothing in them is erased until you choose Erase for good. Restore brings one back as it was, with its address. Restoring a company also brings back the schedules deleted with it.">
          <ul className="divide-y divide-slate-700 rounded-lg border border-slate-700">
            {deleted.map((d) => {
              const key = `${d.kind}:${d.id}`;
              return (
                <li key={key} className="px-5 py-4" data-deleted={key}>
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <span>
                      <span className="block font-semibold text-slate-200">{d.name}</span>
                      <span className="block text-sm text-slate-400">
                        {d.kind === "company" ? "Company" : `Schedule in ${d.companyName}`} · deleted {formatWhen(d.deletedAt, zone)}
                      </span>
                      {d.kind === "company" && d.schedules.length > 0 && (
                        <span className="block text-sm text-slate-400">With its schedules: {d.schedules.join(", ")}</span>
                      )}
                    </span>
                    <span className="flex flex-wrap gap-3">
                      {d.kind === "schedule" && <Button onClick={() => toggle(savedBackupsKey(d.id))} data-backups-open={d.id}>Saved backups</Button>}
                      <Button disabled={req.busy} onClick={() => void restore(d)} data-restore={key}>Restore</Button>
                      <Button variant="danger" disabled={req.busy} onClick={() => toggle(eraseKey(d))} data-erase-open={key}>Erase for good</Button>
                    </span>
                  </div>
                  {d.kind === "company" && d.backupSchedules.length > 0 && (
                    <div className="mt-3 flex flex-wrap gap-3">
                      {d.backupSchedules.map((s) => (
                        <Button key={s.id} size="small" onClick={() => toggle(savedBackupsKey(s.id))} data-backups-open={s.id}>Saved backups of {s.name}</Button>
                      ))}
                    </div>
                  )}
                  {rowError?.key === key && <ErrorLine error={rowError.error} />}
                  {[...(d.kind === "schedule" ? [{ id: d.id, name: d.name }] : d.backupSchedules)].filter((s) => open === savedBackupsKey(s.id)).map((s) => (
                    <SavedBackupsPanel key={s.id} scheduleId={s.id} name={s.name} zone={zone} onClose={() => show(null)} />
                  ))}
                  {open === eraseKey(d) && (
                    <ErasePanel key={eraseKey(d)} target={d} name={d.name} load={preview} busy={req.busy} error={eraseError}
                      onErase={(name, confirmName) => void erase(d, name, confirmName)} onCancel={() => show(null)} />
                  )}
                </li>
              );
            })}
          </ul>
        </Section>
      )}

      {view === "server" && isServerAdmin && erased.length > 0 && (
        <Section title={`Erased (${erased.length})`} data-erased-list=""
          help="Erased for good: nothing of them is left in YoSched. The backup files the server made for them before stay on the server, and you can download them here.">
          <ul className="divide-y divide-slate-700 rounded-lg border border-slate-700">
            {erased.map((e) => (
              <li key={e.id} className="px-5 py-4" data-erased-row={e.id}>
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <span>
                    <span className="block font-semibold text-slate-200">{e.name}</span>
                    <span className="block text-sm text-slate-400">Schedule in {e.companyName}{e.erasedAt ? ` · erased ${formatWhen(e.erasedAt, zone)}` : ""}</span>
                  </span>
                  <Button onClick={() => toggle(savedBackupsKey(e.id))} data-backups-open={e.id}>Saved backups</Button>
                </div>
                {open === savedBackupsKey(e.id) && <SavedBackupsPanel scheduleId={e.id} name={e.name} zone={zone} onClose={() => show(null)} />}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {view === "server" && isServerAdmin && (
        <Section title="Server tools" help="For server administrators. Each one opens its own box." data-server-tools=""
          actions={<>
            <Button onClick={() => toggle("import-company")} data-import-company-open>Import a company</Button>
            <Button onClick={() => toggle("rebuild")} data-rebuild-open>Rebuild from a logins backup</Button>
          </>}>
          {open === "import-company" && (
            <ActionPanel title="Import a company">
              <p className="text-sm text-slate-400">
                Move a company in: a company package exported on another server becomes a new company here, with all its schedules, or nothing at all if any part
                fails. People who already have a login here keep it exactly as it is. While it runs, no other schedule can be made on this server.
              </p>
              {companyImported ? (
                <div role="status" className="space-y-2 rounded-md border border-emerald-700 p-4 text-sm text-slate-200" data-company-imported>
                  <p>Imported as the company /{companyImported.slug}, with these schedules:</p>
                  <ul className="list-disc pl-5">
                    {companyImported.schedules.map((x) => <li key={x.address}><a className="text-sky-400 hover:underline" href={`${BASE_PATH}/${x.address}`}>/{x.address}</a></li>)}
                  </ul>
                  {(companyImported.reAdded ?? []).length > 0 && (
                    <>
                      <p>{reAddedLine(companyImported.signIns)}</p>
                      <ul className="list-disc pl-5" data-company-readded>
                        {(companyImported.reAdded ?? []).map((n) => <li key={n.email}>{n.name} <span className="text-slate-500">{n.email}</span></li>)}
                      </ul>
                    </>
                  )}
                  <KeptHereList people={companyImported.keptHere ?? []} />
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
                  <Button variant="primary" onClick={() => window.location.reload()}>Done</Button>
                </div>
              ) : (
                <form ref={companyImportForm} className="space-y-4" data-import-company-form onSubmit={async (e) => {
                  const f = formOf(e);
                  const r = await req.upload("/api/dir/companies/import", f);
                  if (r) setCompanyImported(r as unknown as NonNullable<typeof companyImported>);
                }}>
                  <FileField label="Package file" name="file" accept=".yosched-backup" required onChange={() => setCompanyChecked(null)} />
                  <Field label="Package passphrase"><input name="passphrase" type="password" required autoComplete="off" className={inputClass} /></Field>
                  <div><Button disabled={req.busy} onClick={() => void checkCompanyImport()}>Check file</Button></div>
                  {companyChecked && (
                    <div className="text-sm text-slate-300" data-import-company-checked>
                      <p>{companyChecked.company.name}: {companyChecked.schedules.length} schedules, {companyChecked.logins} people ({companyChecked.matchedHere} with a login here),
                        {" "}{companyChecked.companyAdmins} company administrators ({companyChecked.companyAdminsMatchedHere} with a login here).</p>
                      <ul className="list-disc pl-5">{companyChecked.schedules.map((x) => <li key={x.slug}>{x.name} <span className="text-slate-500">/{x.slug}</span></li>)}</ul>
                      <p className="mt-2" data-import-company-source>
                        {companyChecked.server
                          ? <>Exported from the server &ldquo;{companyChecked.server.name}&rdquo;{companyChecked.sameServer ? " (this server)" : ""} on {formatWhen(companyChecked.createdAt, zone)}.</>
                          : <>Exported by an older YoSched, which doesn&apos;t record the server or how people sign in.</>}
                      </p>
                      {companyChecked.companyHere && (
                        <p className="mt-1 text-amber-300" data-import-company-here>
                          This company is still on this server, as /{companyChecked.companyHere.slug}. Importing the file makes a separate copy with a new address;
                          it doesn&apos;t change /{companyChecked.companyHere.slug}.
                        </p>
                      )}
                      {companyChecked.server && (companyChecked.signInDetails
                        ? <p className="mt-1">The file has everyone&apos;s sign-in details (a server administrator exported it).
                            {companyChecked.reAddable > 0 && <> {plural(companyChecked.reAddable, "person", "people")} with no login here will be added when you give access, as you choose below.</>}</p>
                        : <p className="mt-1">The file has no sign-in details (a company administrator exported it): people with no login here can&apos;t be added from it.</p>)}
                      <div className="mt-2"><KeptHereList people={companyChecked.keptHere} /></div>
                    </div>
                  )}
                  <NameAndAddress nameLabel="Company name" maxName={100} prefix={`${BASE_PATH}/`} />
                  {companyChecked?.signInDetails && <SignInsChoice />}
                  <CheckField name="withAccess">Give access, and the company administrator role, to the people in the file: those with a login here (the same email exactly) keep it
                    unchanged, and those without one are added from the file when it has their sign-in details</CheckField>
                  <FormButtons busy={req.busy} submit="Import company" onCancel={() => show(null)} />
                </form>
              )}
            </ActionPanel>
          )}

          {open === "rebuild" && (
            <ActionPanel title="Rebuild from a logins backup" data-rebuild="">
              <p className="text-sm text-slate-400">
                Makes again the companies and schedules a logins backup lists that this server doesn&apos;t have, with the same names and addresses
                (old addresses still lead to them). Each schedule is made empty, with you in its Admin group: then open it and restore its own
                backup on its Backup page. Nothing that exists here is changed, and no login is changed.
              </p>
              {rebuilt ? (
                <div role="status" className="space-y-2 rounded-md border border-emerald-700 p-4 text-sm text-slate-200" data-rebuilt>
                  <RebuildResult rebuilt={rebuilt} />
                  <Button variant="primary" onClick={() => window.location.reload()}>Done</Button>
                </div>
              ) : (
                <form className="space-y-4" data-rebuild-form onSubmit={async (e) => {
                  const f = formOf(e);
                  const r = await req.upload("/api/dir/rebuild", f);
                  if (r) { setRebuilt(r as unknown as Rebuilt); router.refresh(); }
                }}>
                  <FileField label="Logins backup file" name="file" accept=".yosched-backup" required />
                  <Field label="Backup passphrase"><input name="passphrase" type="password" required autoComplete="off" className={inputClass} /></Field>
                  <FileField label="Key file (automatic backups only)" name="keyfile" chooseText="Choose key file…" />
                  <FormButtons busy={req.busy} submit="Rebuild" onCancel={() => show(null)} />
                </form>
              )}
            </ActionPanel>
          )}

          {rebuilding.length > 0 && (
            <div className="mt-6 space-y-3">
              <p className="text-sm text-slate-300">Schedules a rebuild did not finish (their addresses stay reserved until you finish or remove them):</p>
              <ul className="divide-y divide-slate-700 rounded-lg border border-slate-700">
                {rebuilding.map((s) => (
                  <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm text-slate-300" data-rebuilding={s.id}>
                    <span>{s.name} <span className="text-slate-500">{s.companyName} /{s.slug}</span></span>
                    <span className="flex gap-3">
                      <Button size="small" disabled={req.busy} onClick={() => void req.post(`/api/dir/rebuild/${encodeURIComponent(s.id)}/resume`, {})}>Finish</Button>
                      <Button size="small" variant="danger" disabled={req.busy}
                        onClick={() => { if (window.confirm(`Remove the unfinished schedule ${s.name}? Its address becomes free again.`)) void req.post(`/api/dir/rebuild/${encodeURIComponent(s.id)}`, {}, true, "DELETE"); }}>Remove</Button>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Section>
      )}
    </div>
  );
}
