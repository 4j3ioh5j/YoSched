"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ActionPanel, Field, inputClass } from "@/components/ui/field";
import { BASE_PATH } from "@/lib/base-path";
import { ADMIN_PATH } from "../admin-path";
import { useDirRequest } from "../use-dir-request";
import { ErrorLine, FormButtons, Section } from "../parts";
import { formatWhen } from "../deleting";
import { movedCompanyHref } from "@/lib/other-server-href";

// Card #613 slice 3a: moving a company to another server, on its Admin page (server administrators only). Step 1
// is the freeze: everything in the company becomes read-only here until it is unfrozen. Step 2 is the export (this
// page's "Export for another server") and the import on the new server; step 3 (slice 3c) is the switch: every page
// of the company here then leads to the same page there. "Undo the switch" goes back to frozen.
// Each change reloads the page, so what it shows is always the saved state.

export type CompanyMoveRow = { toName: string; toAddress: string; frozenAt: string; updatedAt: string; switched: boolean;
  /** Slice 3c: the company's address on the new server and when it was switched (both null until then). */
  toCompanySlug: string | null; movedAt: string | null };
export type MoveServer = { id: string; name: string; address: string };
type Open = "freeze" | "unfreeze" | "switch" | "undo-switch" | null;

export function CompanyMoveSection({ company, move, servers, initialOpen = null }:
  { company: { id: string; slug?: string; name: string }; move: CompanyMoveRow | null; servers: MoveServer[]; initialOpen?: Open }) {
  const req = useDirRequest();
  const [open, setOpen] = useState<Open>(initialOpen);
  const [serverId, setServerId] = useState(servers[0]?.id ?? "");
  const [slug, setSlug] = useState(company.slug ?? "");
  const show = (o: Open) => { req.setError(null); setOpen(o); };
  const target = servers.find((s) => s.id === serverId) ?? null;

  return (
    <Section title="Move to another server" data-company-move=""
      help="Moves this company and its schedules to another server that runs YoSched.">
      <ErrorLine error={req.error} />
      {move?.switched && move.toCompanySlug ? (
        <div className="space-y-3 text-sm text-slate-300" data-company-switched="">
          <p className="rounded-md border border-amber-700 bg-amber-950/30 px-4 py-3 text-amber-200">
            Moved to {move.toName}{move.movedAt ? ` since ${formatWhen(move.movedAt, "UTC")}` : ""}. Every page of {company.name} here now leads
            to the same page at{" "}
            <a className="text-sky-300 underline" href={movedCompanyHref(move.toAddress, move.toCompanySlug)} target="_blank" rel="noopener noreferrer">
              {movedCompanyHref(move.toAddress, move.toCompanySlug)}</a>.
          </p>
          <div><Button onClick={() => show(open === "undo-switch" ? null : "undo-switch")} data-undo-switch-open="">Undo the switch</Button></div>
          {open === "undo-switch" && (
            <ActionPanel title={`Undo the switch of ${company.name}`}>
              <form className="space-y-4" data-undo-switch-form="" onSubmit={(e) => {
                e.preventDefault();
                void req.post(`/api/server/moves/${encodeURIComponent(company.id)}`, { action: "undo-switch", updatedAt: move.updatedAt }, true, "PATCH");
              }}>
                <p className="text-sm text-slate-300">
                  {company.name}&apos;s pages are served here again, still frozen: read-only until it is unfrozen. Nothing on {move.toName} is
                  changed.
                </p>
                <FormButtons busy={req.busy} submit="Undo the switch" onCancel={() => show(null)} />
              </form>
            </ActionPanel>
          )}
        </div>
      ) : move ? (
        <div className="space-y-3 text-sm text-slate-300" data-company-frozen="">
          <p className="rounded-md border border-amber-700 bg-amber-950/30 px-4 py-3 text-amber-200">
            {`Frozen for the move to ${move.toName} (${move.toAddress}) since ${formatWhen(move.frozenAt, "UTC")}.`}{" "}
            Everything in {company.name} is read-only here.
          </p>
          <ol className="list-decimal space-y-1 pl-5" start={2}>
            <li>
              Export this company with &ldquo;Export for another server&rdquo; under Company below, and import it on {move.toName}.
              A change to someone&apos;s sign-in made here after the export doesn&apos;t travel with it.
            </li>
            <li>Switch: this company&apos;s pages here then lead to the same pages on {move.toName}.</li>
          </ol>
          <div className="flex flex-wrap gap-3">
            <Button variant="primary" onClick={() => show(open === "switch" ? null : "switch")} data-switch-open="">Switch…</Button>
            <Button onClick={() => show(open === "unfreeze" ? null : "unfreeze")} data-unfreeze-open="">Unfreeze</Button>
          </div>
          {open === "switch" && (
            <ActionPanel title={`Switch ${company.name} to ${move.toName}`}>
              <form className="space-y-4" data-switch-form="" onSubmit={(e) => {
                e.preventDefault();
                void req.post(`/api/server/moves/${encodeURIComponent(company.id)}`, { action: "switch", toCompanySlug: slug, updatedAt: move.updatedAt }, true, "PATCH");
              }}>
                <Field label={`The company's address on ${move.toName}`}>
                  <input value={slug} onChange={(e) => setSlug(e.target.value)} className={inputClass} maxLength={63} required
                    autoComplete="off" spellCheck={false} data-switch-slug="" />
                </Field>
                <div className="space-y-2 text-sm text-slate-300">
                  <p>Its pages will lead to {`${move.toAddress}${BASE_PATH}/${slug || "…"}/`} followed by each schedule&apos;s address. The import keeps each schedule&apos;s address.</p>
                  <p>
                    Import the company on {move.toName} first. Every page of {company.name} here, at any address it ever had, then leads there;
                    people signed in here sign in there. Undo the switch goes back to frozen.
                  </p>
                </div>
                <FormButtons busy={req.busy} submit="Switch" onCancel={() => show(null)} />
              </form>
            </ActionPanel>
          )}
          {open === "unfreeze" && (
            <ActionPanel title={`Unfreeze ${company.name}`}>
              <form className="space-y-4" data-unfreeze-form="" onSubmit={(e) => {
                e.preventDefault();
                void req.post(`/api/server/moves/${encodeURIComponent(company.id)}`, { updatedAt: move.updatedAt }, true, "DELETE");
              }}>
                <p className="text-sm text-slate-300">
                  {company.name} and its schedules can be changed here again. Nothing on {move.toName} is changed: a copy already
                  imported there stays there.
                </p>
                <FormButtons busy={req.busy} submit="Unfreeze" onCancel={() => show(null)} />
              </form>
            </ActionPanel>
          )}
        </div>
      ) : servers.length === 0 ? (
        <p className="rounded-lg border border-slate-700 px-4 py-3 text-sm text-slate-400" data-no-other-servers="">
          Add the new server under Servers first, on the <a className="text-sky-400 hover:underline" href={`${BASE_PATH}${ADMIN_PATH}`}>Admin page</a>.
        </p>
      ) : (
        <div className="space-y-3">
          <ol className="list-decimal space-y-1 pl-5 text-sm text-slate-300">
            <li>Freeze the company here, so nothing changes while it is copied.</li>
            <li>Export it with &ldquo;Export for another server&rdquo; under Company below, and import it on the new server.</li>
            <li>Switch: this company&apos;s pages here then lead to the same pages on the new server.</li>
          </ol>
          <div className="flex max-w-xl flex-wrap items-end gap-3">
            <div className="min-w-[16rem] flex-1">
              <Field label="New server">
                <select value={serverId} onChange={(e) => { setServerId(e.target.value); if (open) show(null); }} className={inputClass} data-move-server="">
                  {servers.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.address})</option>)}
                </select>
              </Field>
            </div>
            <Button variant="primary" onClick={() => show(open === "freeze" ? null : "freeze")} data-freeze-open="">Freeze…</Button>
          </div>
          {open === "freeze" && target && (
            <ActionPanel title={`Freeze ${company.name} for the move to ${target.name}`}>
              <form className="space-y-4" data-freeze-form="" onSubmit={(e) => {
                e.preventDefault();
                void req.post("/api/server/moves", { companyId: company.id, serverId: target.id });
              }}>
                <div className="space-y-2 text-sm text-slate-300">
                  <p>
                    {company.name} and every one of its schedules become read-only here, for everyone: nobody can change a schedule,
                    its people or its settings, and no backup can be restored into it. Every page of its schedules says it is moving
                    to {target.name}. People can still sign in and look.
                  </p>
                  <p>Work already under way in its schedules finishes first. Unfreeze undoes this at any time before the switch.</p>
                </div>
                <FormButtons busy={req.busy} submit="Freeze" onCancel={() => show(null)} />
              </form>
            </ActionPanel>
          )}
        </div>
      )}
    </Section>
  );
}
