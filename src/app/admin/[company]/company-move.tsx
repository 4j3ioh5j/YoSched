"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ActionPanel, Field, inputClass } from "@/components/ui/field";
import { BASE_PATH } from "@/lib/base-path";
import { ADMIN_PATH } from "../admin-path";
import { useDirRequest } from "../use-dir-request";
import { ErrorLine, FormButtons, Section } from "../parts";
import { formatWhen } from "../deleting";

// Card #613 slice 3a: moving a company to another server, on its Admin page (server administrators only). Step 1
// is the freeze: everything in the company becomes read-only here until it is unfrozen. Step 2 is the export (this
// page's "Export for another server") and the import on the new server; step 3, the switch, comes in slice 3c.
// Each change reloads the page, so what it shows is always the saved state.

export type CompanyMoveRow = { toName: string; toAddress: string; frozenAt: string; updatedAt: string; switched: boolean };
export type MoveServer = { id: string; name: string; address: string };
type Open = "freeze" | "unfreeze" | null;

export function CompanyMoveSection({ company, move, servers, initialOpen = null }:
  { company: { id: string; name: string }; move: CompanyMoveRow | null; servers: MoveServer[]; initialOpen?: Open }) {
  const req = useDirRequest();
  const [open, setOpen] = useState<Open>(initialOpen);
  const [serverId, setServerId] = useState(servers[0]?.id ?? "");
  const show = (o: Open) => { req.setError(null); setOpen(o); };
  const target = servers.find((s) => s.id === serverId) ?? null;

  return (
    <Section title="Move to another server" data-company-move=""
      help="Moves this company and its schedules to another server that runs YoSched.">
      <ErrorLine error={req.error} />
      {move ? (
        <div className="space-y-3 text-sm text-slate-300" data-company-frozen="">
          <p className="rounded-md border border-amber-700 bg-amber-950/30 px-4 py-3 text-amber-200">
            {move.switched
              ? `Switched to ${move.toName} (${move.toAddress}).`
              : `Frozen for the move to ${move.toName} (${move.toAddress}) since ${formatWhen(move.frozenAt, "UTC")}.`}{" "}
            Everything in {company.name} is read-only here.
          </p>
          {!move.switched && (
            <>
              <ol className="list-decimal space-y-1 pl-5" start={2}>
                <li>
                  Export this company with &ldquo;Export for another server&rdquo; under Company below, and import it on {move.toName}.
                  A change to someone&apos;s sign-in made here after the export doesn&apos;t travel with it.
                </li>
                <li>Switch: this company&apos;s pages here then lead to {move.toName}. (Coming in a later update.)</li>
              </ol>
              <div><Button onClick={() => show(open === "unfreeze" ? null : "unfreeze")} data-unfreeze-open="">Unfreeze</Button></div>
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
            </>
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
            <li>Switch: this company&apos;s pages here then lead to the new server. (Coming in a later update.)</li>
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
