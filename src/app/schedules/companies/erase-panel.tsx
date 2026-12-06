"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ActionPanel, Field, inputClass } from "@/components/ui/field";
import { ErrorLine, FormButtons } from "./parts";
import { nameMatches, type EraseLoad, type ErasePreview, type EraseTarget } from "./deleting";

// Card #719 slice 2b: the "Erase for good" panel of a row on the Deleted list. It says, in plain
// words, what is erased, what stays reserved and who is left with nothing, then waits for the name
// typed exactly. The panel is made fresh each time it opens, so the typed name never carries over.

/** A list of people: name, then email. */
function PeopleList({ people }: { people: { name: string; email: string }[] }) {
  return (
    <ul className="divide-y divide-slate-800 rounded-md border border-slate-700">
      {people.map((p, i) => (
        <li key={`${p.email}:${i}`} className="px-4 py-2">
          <span className="text-slate-100">{p.name}</span>
          {p.email && <span className="ml-2 text-slate-400">{p.email}</span>}
        </li>
      ))}
    </ul>
  );
}

/** "/example-health/nights": the address as the server gave it, with one leading slash. */
const shownAddress = (a: string) => `/${a.replace(/^\/+/, "")}`;

/** The panel with the preview read: what happens, the name to type, the solid red final button
 *  (enabled only by the exact name) and Cancel. `typed` is held by the caller. */
export function EraseForm({ preview, typed, onTyped, busy, error, onErase, onCancel }:
  { preview: ErasePreview; typed: string; onTyped: (v: string) => void; busy: boolean; error: string | null;
    onErase: (confirmName: string) => void; onCancel: () => void }) {
  const company = preview.kind === "company";
  const what = company ? "company" : "schedule";
  const ready = nameMatches(typed, preview.name);
  return (
    <form className="space-y-5 text-sm text-slate-300" data-erase-form="" onSubmit={(e) => { e.preventDefault(); if (ready && !busy) onErase(typed); }}>
      <p>Everything in it is erased: staff, shifts, requests, settings and history. This can&apos;t be undone, and it can&apos;t be restored afterward.</p>
      {company && preview.schedules.length > 0 && (
        <p data-erase-schedules="">
          Its schedules are erased with it: {preview.schedules.map((s) => (s.alone ? `${s.name} (deleted earlier on its own)` : s.name)).join(", ")}
        </p>
      )}
      <p>
        Its address {shownAddress(preview.address)} and its old addresses stay reserved: they never lead to another {what}, and no new {what} can use them.
      </p>
      <p>Backups made before now stay on the server: you can still download them from the Erased list on this page. A backup file can be restored into a new schedule.</p>
      {preview.people.length > 0 && (
        <div className="space-y-2" data-erase-people="">
          <p>These people could open only {company ? "this company's schedules" : "this schedule"}. They keep their sign-in, but it will open nothing:</p>
          <PeopleList people={preview.people} />
        </div>
      )}
      {company && preview.companyAdmins.length > 0 && (
        <div className="space-y-2" data-erase-admins="">
          <p>Its company administrators lose that role:</p>
          <PeopleList people={preview.companyAdmins} />
        </div>
      )}
      <Field label={`Type the ${what}'s name to erase it`} hint={<>Exactly as shown: <b className="text-slate-300">{preview.name}</b>, with the same capital letters.</>}>
        <input name="confirmName" value={typed} onChange={(e) => onTyped(e.target.value)} autoComplete="off" spellCheck={false} className={inputClass} />
      </Field>
      <ErrorLine error={error} />
      <FormButtons busy={busy} submit="Erase for good" variant="danger-solid" ready={ready} onCancel={onCancel} />
    </form>
  );
}

/** The whole panel: loading, the preview's own error (with Cancel), or the form. `name` is the row's
 *  name, shown until the preview (the server's current name) is read. */
export function ErasePanel({ target, name, load, busy, error, onErase, onCancel }:
  { target: EraseTarget; name: string; load: EraseLoad | null; busy: boolean; error: string | null;
    onErase: (name: string, confirmName: string) => void; onCancel: () => void }) {
  const [typed, setTyped] = useState("");
  const shownName = load?.ok ? load.preview.name : name;
  return (
    <ActionPanel title={`Erase ${shownName} for good?`} tone="danger" data-erase-panel={`${target.kind}:${target.id}`}>
      {load === null ? (
        <>
          <p className="text-sm text-slate-400" data-erase-loading="">Reading what will be erased…</p>
          <div><Button onClick={onCancel}>Cancel</Button></div>
        </>
      ) : !load.ok ? (
        <>
          <ErrorLine error={load.error} />
          <div><Button onClick={onCancel}>Cancel</Button></div>
        </>
      ) : (
        <EraseForm preview={load.preview} typed={typed} onTyped={setTyped} busy={busy} error={error}
          onErase={(confirmName) => onErase(load.preview.name, confirmName)} onCancel={onCancel} />
      )}
    </ActionPanel>
  );
}

/** After an erase the page reloads and says so once. */
export function ErasedLine({ name }: { name: string | null }) {
  return name ? <p role="status" className="mt-4 rounded-md border border-emerald-700 px-4 py-3 text-sm text-slate-200" data-erased="">{name} was erased.</p> : null;
}
