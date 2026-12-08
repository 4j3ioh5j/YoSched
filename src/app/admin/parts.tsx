"use client";

import { useState, type ReactNode } from "react";
import { BASE_PATH } from "@/lib/base-path";
import { Button } from "@/components/ui/button";
import { Field, inputClass, ActionPanel } from "@/components/ui/field";
import { formOf, SLUG_PATTERN, type DirRequest } from "./use-dir-request";
import { nameMatches, type StrandedPerson } from "./deleting";
import { adminHref } from "./admin-path";

// Card #719: pieces the companies, company and schedule pages share.

export { ADMIN_PATH, adminHref } from "./admin-path";

/** Card #733: after a rename the page's own address changed: go to the new one (a stale tab still
 *  forwards there). */
export function goToAdmin(company: string, schedule?: string) {
  window.location.replace(`${BASE_PATH}${adminHref(company, schedule)}`);
}

export function Crumbs({ items }: { items: { label: string; href?: string }[] }) {
  return (
    <nav className="mb-4 text-sm text-slate-400" aria-label="Where you are">
      {items.map((it, i) => (
        <span key={i}>
          {i > 0 && <span className="mx-1.5 text-slate-600">›</span>}
          {it.href ? <a href={`${BASE_PATH}${it.href}`} className="text-sky-400 hover:underline">{it.label}</a> : <span>{it.label}</span>}
        </span>
      ))}
    </nav>
  );
}

export function Section({ title, help, actions, children, ...data }: { title: string; help?: ReactNode; actions?: ReactNode; children?: ReactNode } & Record<`data-${string}`, string>) {
  return (
    <section className="mt-10" {...data}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-slate-100">{title}</h2>
        {actions && <div className="flex flex-wrap gap-3">{actions}</div>}
      </div>
      {help && <p className="-mt-1 mb-3 text-sm text-slate-400">{help}</p>}
      {children}
    </section>
  );
}

export function ErrorLine({ error }: { error: string | null }) {
  return error ? <p role="alert" className="mt-4 rounded-md border border-red-800 bg-red-950/40 px-4 py-3 text-sm text-red-300">{error}</p> : null;
}

/** The Save/Cancel row at the bottom of an action's box. `ready` false keeps the main button off
 *  (card #719 2a: Delete waits for the typed name). */
export function FormButtons({ busy, submit, onCancel, variant = "primary", ready = true }: { busy: boolean; submit: string; onCancel: () => void; variant?: "primary" | "danger-solid"; ready?: boolean }) {
  return (
    <div className="flex flex-wrap gap-3 pt-1">
      <Button type="submit" variant={variant} disabled={busy || !ready}>{busy ? "Working…" : submit}</Button>
      <Button onClick={onCancel} disabled={busy}>Cancel</Button>
    </div>
  );
}

/** Name and web address, each labeled, side by side on a wide screen. */
export function NameAndAddress({ nameLabel, name, slug, maxName, prefix }: { nameLabel: string; name?: string; slug?: string; maxName: number; prefix: string }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label={nameLabel}><input name="name" required maxLength={maxName} defaultValue={name} className={inputClass} /></Field>
      <Field label="Web address" hint={<>{prefix}<b>address</b>. Lowercase letters, numbers and dashes.</>}>
        <input name="slug" required maxLength={63} pattern={SLUG_PATTERN} defaultValue={slug} className={inputClass} />
      </Field>
    </div>
  );
}

/** Export as a package: the passphrase twice, then the file downloads. */
export function ExportForm({ req, title, help, onExport, onCancel, submit, ...data }:
  { req: DirRequest; title: string; help: ReactNode; onExport: (f: FormData) => void; onCancel: () => void; submit: string } & Record<`data-${string}`, string>) {
  return (
    <ActionPanel title={title}>
      <form className="space-y-4" onSubmit={(e) => onExport(formOf(e))} {...data}>
        <p className="text-sm text-slate-400">{help}</p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Passphrase" hint="12 or more characters. You need it to import the file."><input name="passphrase" type="password" required minLength={12} autoComplete="new-password" className={inputClass} /></Field>
          <Field label="The passphrase again"><input name="again" type="password" required minLength={12} autoComplete="new-password" className={inputClass} /></Field>
        </div>
        <FormButtons busy={req.busy} submit={submit} onCancel={onCancel} />
      </form>
    </ActionPanel>
  );
}

/** A list of things to open (companies or schedules): the whole row is the link. */
export function LinkList({ rows, empty }: { rows: ListRow[]; empty: string }) {
  if (!rows.length) return <p className="rounded-lg border border-slate-700 px-4 py-4 text-sm text-slate-400">{empty}</p>;
  return (
    <ul className="divide-y divide-slate-700 overflow-hidden rounded-lg border border-slate-700">
      {rows.map((r) => (
        <li key={r.key}>
          <a href={rowHref(r)} {...(r.external ? { target: "_blank", rel: "noopener noreferrer", "data-other-server": r.key } : {})}
            className="flex items-center justify-between gap-4 px-5 py-4 hover:bg-slate-800/70">
            <span>
              <span className="block font-semibold text-slate-100">{r.name}{r.tag && <span data-row-tag={r.tag}
                className="ml-2 rounded border border-amber-700 px-1.5 py-0.5 align-middle text-xs font-normal text-amber-300">{r.tag}</span>}</span>
              <span className="block text-sm text-slate-400">{r.meta}</span>
            </span>
            {r.external
              ? <span className="text-sm text-sky-400">Open <span aria-hidden>↗</span></span>
              : <span aria-hidden className="text-2xl text-slate-500">›</span>}
          </a>
        </li>
      ))}
    </ul>
  );
}

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** external (card #613 slice 2): another server's page, at that server's own address (an absolute href, opened in
 *  a new tab with no opener and no referrer); every other row is a path on this server. */
export type ListRow = { key: string; href: string; name: string; meta: string; external?: boolean; /** Card #613 3a: e.g. "Moving". */ tag?: string };

/** Where a row goes: an external row's own address, else the path under this server's BASE_PATH. */
export const rowHref = (r: ListRow) => (r.external ? r.href : `${BASE_PATH}${r.href}`);

/** Card #613: how many rows a list on the Admin home shows before the rest go into its dropdown and its
 *  All page. A fixed display size, not a setting. */
export const LIST_LIMIT = 10;

/** Card #613: a list on the Admin home. The first LIST_LIMIT rows; past that, a dropdown with every row
 *  and an Open button; and always the link to the full list ("All companies (N) ›"). */
export function ShortList({ rows, empty, pick, all }: { rows: ListRow[]; empty: string; pick: string; all: { href: string; label: string } }) {
  return (
    <>
      <LinkList rows={rows.slice(0, LIST_LIMIT)} empty={empty} />
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        {rows.length > LIST_LIMIT ? <JumpMenu rows={rows} label={pick} /> : <span />}
        <a href={`${BASE_PATH}${all.href}`} className="text-sm text-sky-400 hover:underline" data-all-link={all.href}>{all.label} ({rows.length}) ›</a>
      </div>
    </>
  );
}

/** Card #613: open any row of a long list. */
function JumpMenu({ rows, label }: { rows: ListRow[]; label: string }) {
  const [to, setTo] = useState("");
  return (
    <form className="flex flex-wrap items-center gap-2" data-jump-menu=""
      onSubmit={(e) => {
        e.preventDefault();
        const r = rows.find((x) => x.href === to);
        if (!r) return;
        if (r.external) window.open(r.href, "_blank", "noopener,noreferrer"); // card #613 slice 2: another server
        else window.location.assign(rowHref(r));
      }}>
      <select aria-label={label} value={to} onChange={(e) => setTo(e.target.value)} className={`${inputClass} w-72 max-w-full`}>
        <option value="">{label}</option>
        {rows.map((r) => <option key={r.key} value={r.href}>{r.name}</option>)}
      </select>
      <Button type="submit" disabled={!to}>Open</Button>
    </form>
  );
}

/** Card #719 2a: the people a delete leaves with no schedule to open (the signed-in login marked "(you)"). */
export function PeopleLeft({ people, intro, none }: { people: StrandedPerson[]; intro: string; none: string }) {
  if (!people.length) return <p className="text-sm text-slate-300" data-no-stranded="">{none}</p>;
  return (
    <div className="space-y-2 text-sm text-slate-300" data-stranded="">
      <p>{intro}</p>
      <ul className="divide-y divide-slate-800 rounded-md border border-slate-700">
        {people.map((p) => (
          <li key={p.loginId} className="px-4 py-2">
            <span className="text-slate-100">{p.name}</span>
            {p.email && <span className="ml-2 text-slate-400">{p.email}</span>}
            {p.you && <span className="ml-2 font-semibold text-amber-300">(you)</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Card #719 2a: a Delete box. What happens (children), the name to type, and the red final
 *  button, enabled only when the name is typed exactly. The box is made fresh each time it opens,
 *  so the typed name never carries over; `error` is this box's own. */
export function DeleteForm({ what, name, busy, error, onDelete, onCancel, children, ...data }:
  { what: "schedule" | "company"; name: string; busy: boolean; error: string | null; onDelete: (confirmName: string) => void; onCancel: () => void; children: ReactNode } & Record<`data-${string}`, string>) {
  const [typed, setTyped] = useState("");
  const ready = nameMatches(typed, name);
  return (
    <ActionPanel title={`Delete ${what}`} tone="danger">
      <form className="space-y-5" {...data} onSubmit={(e) => { e.preventDefault(); if (ready) onDelete(typed); }}>
        {children}
        <Field label={`To confirm, type the ${what}'s name: ${name}`} hint="Exactly as shown, with the same capital letters.">
          <input name="confirmName" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} className={inputClass} />
        </Field>
        <ErrorLine error={error} />
        <FormButtons busy={busy} submit={`Delete ${what}`} variant="danger-solid" ready={ready} onCancel={onCancel} />
      </form>
    </ActionPanel>
  );
}
