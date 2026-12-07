"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ActionPanel, Field, inputClass } from "@/components/ui/field";
import { otherServerOpenHref } from "@/lib/other-server-href";
import { formOf, useDirRequest, type DirRequest } from "./use-dir-request";
import { ErrorLine, FormButtons } from "./parts";
import type { OtherServerView } from "./list-rows";

// Card #613 slice 2: adding, editing and removing the other servers on this server's Admin home (server
// administrators only; the routes check again). Each change reloads the page, so what it shows is always the
// saved list. Edit and Remove send the row's updatedAt as the page saw it: a row changed since is refused.

export const OTHER_SERVERS_HELP = "Other servers are links only. Each one is signed in to at its own address.";

/** Name and web address, side by side on a wide screen. */
function ServerFields({ name, address }: { name?: string; address?: string }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Server name"><input name="name" required maxLength={100} defaultValue={name} className={inputClass} /></Field>
      <Field label="Web address" hint={<>http or https and the host name only, without /yosched.</>}>
        <input name="address" type="url" required maxLength={300} defaultValue={address} placeholder="https://" className={inputClass} />
      </Field>
    </div>
  );
}

const fields = (f: FormData) => ({ name: String(f.get("name") ?? ""), address: String(f.get("address") ?? "") });

export function AddServerPanel({ req, onCancel }: { req: DirRequest; onCancel: () => void }) {
  return (
    <ActionPanel title="Add server">
      <form className="space-y-4" data-add-server-form="" onSubmit={(e) => { void req.post("/api/server/servers", fields(formOf(e))); }}>
        <p className="text-sm text-slate-400">The server's own web address. Open takes you there, where you sign in.</p>
        <ServerFields />
        <FormButtons busy={req.busy} submit="Add server" onCancel={onCancel} />
      </form>
    </ActionPanel>
  );
}

type Panel = { kind: "add" } | { kind: "edit" | "remove"; id: string } | null;

/** The All servers page: each other server with Open, Edit and Remove, and Add server. */
export function OtherServersEditor({ servers }: { servers: OtherServerView[] }) {
  const req = useDirRequest();
  const [panel, setPanel] = useState<Panel>(null);
  const show = (p: Panel) => { req.setError(null); setPanel(p); };
  const target = panel && panel.kind !== "add" ? servers.find((s) => s.id === panel.id) ?? null : null;
  return (
    <div data-other-servers-editor="">
      <div className="mb-3 flex justify-end">
        <Button variant="primary" onClick={() => show(panel?.kind === "add" ? null : { kind: "add" })} data-add-server-open="">Add server</Button>
      </div>
      <ErrorLine error={req.error} />
      {panel?.kind === "add" && <AddServerPanel req={req} onCancel={() => show(null)} />}
      {servers.length === 0
        ? <p className="rounded-lg border border-slate-700 px-4 py-4 text-sm text-slate-400">No other servers yet.</p>
        : (
          <ul className="divide-y divide-slate-700 overflow-hidden rounded-lg border border-slate-700">
            {servers.map((s) => (
              <li key={s.id} className="px-5 py-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span>
                    <span className="block font-semibold text-slate-100">{s.name}</span>
                    <span className="block text-sm text-slate-400">{s.address}</span>
                  </span>
                  <span className="flex flex-wrap items-center gap-3">
                    <a href={otherServerOpenHref(s.address)} target="_blank" rel="noopener noreferrer" className="text-sm text-sky-400 hover:underline" data-other-server={s.id}>
                      Open <span aria-hidden>↗</span>
                    </a>
                    <Button onClick={() => show(panel?.kind === "edit" && panel.id === s.id ? null : { kind: "edit", id: s.id })} data-edit-server={s.id}>Edit</Button>
                    <Button variant="danger" onClick={() => show(panel?.kind === "remove" && panel.id === s.id ? null : { kind: "remove", id: s.id })} data-remove-server={s.id}>Remove</Button>
                  </span>
                </div>
                {target?.id === s.id && panel?.kind === "edit" && (
                  <div className="mt-4">
                    <ActionPanel title={`Edit ${s.name}`}>
                      <form className="space-y-4" data-edit-server-form={s.id}
                        onSubmit={(e) => { void req.post(`/api/server/servers/${encodeURIComponent(s.id)}`, { ...fields(formOf(e)), updatedAt: s.updatedAt }, true, "PATCH"); }}>
                        <ServerFields name={s.name} address={s.address} />
                        <FormButtons busy={req.busy} submit="Save" onCancel={() => show(null)} />
                      </form>
                    </ActionPanel>
                  </div>
                )}
                {target?.id === s.id && panel?.kind === "remove" && (
                  <div className="mt-4">
                    <ActionPanel title={`Remove ${s.name}`}>
                      <form className="space-y-4" data-remove-server-form={s.id}
                        onSubmit={(e) => { e.preventDefault(); void req.post(`/api/server/servers/${encodeURIComponent(s.id)}`, { updatedAt: s.updatedAt }, true, "DELETE"); }}>
                        <p className="text-sm text-slate-300">This takes {s.name} off this list only. The server itself, its companies and its people are not changed.</p>
                        <FormButtons busy={req.busy} submit="Remove" variant="danger-solid" onCancel={() => show(null)} />
                      </form>
                    </ActionPanel>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
    </div>
  );
}
