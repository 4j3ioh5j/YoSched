"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ActionPanel, Field, inputClass } from "@/components/ui/field";
import type { ServerAdmin } from "@/lib/directory/server-overview";
import { ADMIN_PATH } from "../admin-path";
import { formOf, useDirRequest } from "../use-dir-request";
import { ErrorLine, FormButtons } from "../parts";
import { BASE_PATH } from "@/lib/base-path";

// Card #802: this server's administrators, with Add (a person who already signs in here, by the email they sign
// in with) and Remove on each row while there is more than one (the server refuses the last one anyway). Each
// change reloads the page, so the list is always the saved one; removing oneself leaves for the Admin home.

export const ADD_ADMIN_HELP = "A server administrator manages this server: its companies, backups, sign-in rules and everyone's sign-in details. They must already sign in here.";

type Panel = { kind: "add" } | { kind: "remove"; id: string } | null;

export function ServerAdmins({ admins, me }: { admins: ServerAdmin[]; me: string }) {
  const req = useDirRequest();
  const [panel, setPanel] = useState<Panel>(null);
  const show = (p: Panel) => { req.setError(null); setPanel(p); };
  const remove = async (id: string) => {
    const done = await req.post(`/api/server/admins/${encodeURIComponent(id)}`, {}, id !== me, "DELETE");
    if (done && id === me) window.location.assign(`${BASE_PATH}${ADMIN_PATH}`);
  };
  return (
    <section data-server-admins-section="">
      <div className="mt-6 mb-2 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-slate-100">Server administrators</h2>
        <Button variant="primary" onClick={() => show(panel?.kind === "add" ? null : { kind: "add" })} data-add-admin-open="">Add server administrator</Button>
      </div>
      <ErrorLine error={req.error} />
      {panel?.kind === "add" && (
        <ActionPanel title="Add server administrator">
          <form className="space-y-4" data-add-admin-form=""
            onSubmit={(e) => { void req.post("/api/server/admins", { email: String(formOf(e).get("email") ?? "") }); }}>
            <p className="text-sm text-slate-400">{ADD_ADMIN_HELP}</p>
            <Field label="Email" hint="The email they sign in with.">
              <input name="email" type="email" required maxLength={320} autoComplete="off" className={inputClass} />
            </Field>
            <FormButtons busy={req.busy} submit="Add" onCancel={() => show(null)} />
          </form>
        </ActionPanel>
      )}
      <ul className="divide-y divide-slate-700 rounded-lg border border-slate-700 text-sm" data-server-admins="">
        {admins.map((a) => (
          <li key={a.id} className="px-4 py-2">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span>
                <span className="text-slate-100">{a.name}</span>
                {a.id === me && <span className="ml-2 text-xs text-slate-400">(you)</span>}
                {a.email && <span className="ml-2 text-slate-400">{a.email}</span>}
              </span>
              {admins.length > 1 && (
                <Button variant="danger" onClick={() => show(panel?.kind === "remove" && panel.id === a.id ? null : { kind: "remove", id: a.id })} data-remove-admin={a.id}>Remove</Button>
              )}
            </div>
            {panel?.kind === "remove" && panel.id === a.id && (
              <div className="mt-3">
                <ActionPanel title={`Remove ${a.name}`}>
                  <form className="space-y-4" data-remove-admin-form={a.id} onSubmit={(e) => { e.preventDefault(); void remove(a.id); }}>
                    <p className="text-sm text-slate-300">
                      {a.id === me
                        ? "You will no longer be a server administrator, and this page will close for you. Your sign-in and your schedules are not changed."
                        : `${a.name} will no longer be a server administrator. Their sign-in and their schedules are not changed.`}
                    </p>
                    <FormButtons busy={req.busy} submit="Remove" variant="danger-solid" onCancel={() => show(null)} />
                  </form>
                </ActionPanel>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
