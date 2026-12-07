"use client";

import { useEffect, useRef, useState } from "react";
import { BASE_PATH } from "@/lib/base-path";
import { Button } from "@/components/ui/button";
import { ActionPanel, Field, FileField, inputClass } from "@/components/ui/field";
import { useDirRequest } from "../use-dir-request";
import { FormButtons } from "../parts";
import type { RestoreSummary } from "@/lib/directory/company-restore";
import { SIGN_IN_RULES_SKIPPED } from "@/lib/backup/reminder";

// Card #753 slice D2: "Restore this company" on the company's page, for its administrators and the Server
// Admins. A file (a company package of this company, made on this server) or one of the company's safety
// copies; Check file shows what will change, then Restore. A check answer lands only while the same source is
// still chosen (a late answer for another file is dropped).

type Saved = { name: string; bytes: number; modifiedAt: string };
type Choice = { kind: "new"; slug: string } | { kind: "leave" };

const list = (xs: string[]) => xs.join(", ");

type Done = RestoreSummary & { safetyFile: string; signInRulesSkipped: boolean };

/** What the panel says after a restore: the first line, then (after the summary) the rest. Card #790: the
 *  sign-in notice when an old file's rules were left alone, in the words the schedule restore uses. */
export function companyRestoreDoneText(name: string, r: Pick<Done, "safetyFile" | "signInRulesSkipped">): string[] {
  const lines = [`${name} was restored.`,
    `The company as it was just before is saved as the safety copy "${r.safetyFile}". Restoring it on this page puts that back. The people of the restored schedules sign in again.`];
  if (r.signInRulesSkipped) lines.push(SIGN_IN_RULES_SKIPPED);
  return lines;
}

export function RestoreCompany({ company, isServerAdmin, onCancel }: { company: { id: string; slug: string; name: string }; isServerAdmin: boolean; onCancel: () => void }) {
  const req = useDirRequest();
  const form = useRef<HTMLFormElement>(null);
  const [saved, setSaved] = useState<Saved[] | null>(null);
  const [source, setSource] = useState<string>("file"); // "file", or the name of a saved safety copy
  const [checked, setChecked] = useState<RestoreSummary | null>(null);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [done, setDone] = useState<Done | null>(null);
  const sourceKey = useRef(0); // bumped on every change of the chosen file or copy
  const path = (p: string) => `${p}?companyId=${encodeURIComponent(company.id)}`;

  useEffect(() => {
    let live = true;
    void fetch(`${BASE_PATH}${path("/api/dir/companies/backup-restore")}`).then((r) => (r.ok ? r.json() : { files: [] })).then((j: { files?: Saved[] }) => {
      if (live) setSaved(j.files ?? []);
    }).catch(() => { if (live) setSaved([]); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [company.id]);

  const changed = () => { sourceKey.current++; setChecked(null); setChoices({}); };

  function body(): FormData | null {
    const el = form.current;
    if (!el) return null;
    const f = new FormData(el);
    if (source !== "file") { f.delete("file"); f.delete("keyfile"); f.set("saved", source); }
    const out: Record<string, unknown> = {};
    for (const [id, c] of Object.entries(choices)) out[id] = c.kind === "leave" ? { leave: true } : { slug: c.slug };
    f.set("choices", JSON.stringify(out));
    return f;
  }

  async function check() {
    const f = body();
    if (!f) return;
    const key = sourceKey.current;
    const r = await req.upload(path("/api/dir/companies/backup-restore/check"), f);
    if (!r || key !== sourceKey.current) return;
    const s = r as unknown as RestoreSummary;
    setChecked(s);
    setChoices((old) => Object.fromEntries(s.erased.map((e) => [e.id, old[e.id] ?? { kind: "new", slug: e.suggested }])));
  }

  async function restore() {
    const f = body();
    if (!f) return;
    const key = sourceKey.current;
    const r = await req.upload(path("/api/dir/companies/backup-restore"), f);
    if (!r || key !== sourceKey.current) return;
    setDone(r as unknown as Done);
  }

  if (done) {
    const [first, ...rest] = companyRestoreDoneText(company.name, done);
    return (
      <ActionPanel title="Restore this company" data-restore-company-done="">
        <div role="status" className="space-y-2 rounded-md border border-emerald-700 p-4 text-sm text-slate-200">
          <p>{first}</p>
          <Summary s={done} />
          {rest.map((l, i) => <p key={i} className="text-slate-400">{l}</p>)}
          <Button variant="primary" onClick={() => window.location.reload()}>Done</Button>
        </div>
      </ActionPanel>
    );
  }

  const ready = checked !== null && checked.erased.every((e) => choices[e.id]);
  return (
    <ActionPanel title="Restore this company" data-restore-company-form="">
      <div className="space-y-2 text-sm text-slate-400">
        <p>
          Put {company.name} back as it was in one of its backups: a company package exported from this company on this server, or one of
          the safety copies a restore leaves. Its schedules get the file&apos;s data, and its name and company administrators become the
          file&apos;s. Schedules made since are left as they are. Nothing outside this company changes.
        </p>
        <p>
          {isServerAdmin
            ? "How its people sign in (password and two-factor sign-in) comes back too, for people who belong to this company alone. Someone who is also in another company, or is a server administrator, keeps their sign-in as it is now."
            : "How people sign in is never changed by a company administrator's restore: only a server administrator's restore puts passwords and two-factor sign-in back."}
        </p>
        <p>First, a safety copy of the company as it is now is saved on the server. Restoring that copy on this page undoes the restore.</p>
      </div>
      <form ref={form} className="space-y-4" onSubmit={(e) => { e.preventDefault(); void restore(); }}>
        <Field label="Restore from">
          <select className={inputClass} value={source} onChange={(e) => { setSource(e.target.value); changed(); }} data-restore-source="">
            <option value="file">A file from this computer</option>
            {(saved ?? []).map((s) => <option key={s.name} value={s.name}>Safety copy of {new Date(s.modifiedAt).toLocaleString(undefined, { hourCycle: "h23" })}</option>)}
          </select>
        </Field>
        {source === "file" && <FileField label="Backup file" name="file" accept=".yosched-backup" required onChange={changed} />}
        {source === "file" && <FileField label="Key file (automatic backups only)" name="keyfile" chooseText="Choose key file…" onChange={() => setChecked(null)} />}
        <Field label="Passphrase"><input name="passphrase" type="password" required autoComplete="off" className={inputClass} onChange={() => setChecked(null)} /></Field>
        <div><Button disabled={req.busy} onClick={() => void check()} data-restore-check="">Check file</Button></div>
        {req.error && <p role="alert" className="text-sm text-red-300">{req.error}</p>}
        {checked && (
          <div className="space-y-3 rounded-md border border-slate-700 p-4 text-sm text-slate-300" data-restore-checked="">
            <Summary s={checked} />
            {checked.erased.map((e) => {
              const c = choices[e.id];
              return (
                <fieldset key={e.id} className="space-y-2" data-restore-erased={e.slug}>
                  <legend className="text-slate-200">{e.name} (/{company.slug}/{e.slug}) was erased since this backup. Its address stays retired.</legend>
                  <label className="flex items-center gap-2">
                    <input type="radio" checked={c?.kind === "new"} onChange={() => setChoices({ ...choices, [e.id]: { kind: "new", slug: e.suggested } })} />
                    <span>Make it again at</span>
                    <input className={`${inputClass} max-w-xs`} value={c?.kind === "new" ? c.slug : e.suggested} disabled={c?.kind !== "new"}
                      onChange={(ev) => setChoices({ ...choices, [e.id]: { kind: "new", slug: ev.target.value } })} aria-label={`New address for ${e.name}`} />
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="radio" checked={c?.kind === "leave"} onChange={() => setChoices({ ...choices, [e.id]: { kind: "leave" } })} />
                    <span>Leave it out</span>
                  </label>
                </fieldset>
              );
            })}
          </div>
        )}
        <FormButtons busy={req.busy} submit="Restore" onCancel={onCancel} variant="danger-solid" ready={ready} />
      </form>
    </ActionPanel>
  );
}

function Summary({ s }: { s: RestoreSummary }) {
  const lines: string[] = [];
  if (s.kind === "safety") lines.push("This is a safety copy: everything goes back to how it was when it was saved.");
  lines.push(`Company name: ${s.companyName}.`);
  if (s.replaced.length) lines.push(`Restored: ${list(s.replaced)}.`);
  if (s.broughtBack.length) lines.push(`Brought back from Deleted and restored: ${list(s.broughtBack)}.`);
  if (s.remade.length) lines.push(`Made again: ${s.remade.map((r) => `${r.from} at ${r.slug}`).join(", ")}.`);
  if (s.leftOut.length) lines.push(`Left out: ${list(s.leftOut)}.`);
  if (s.left.length) lines.push(`Made since the backup, left as they are: ${list(s.left.map((l) => l.slug))}.`);
  if (s.movedToDeleted.length) lines.push(`Moved to Deleted (not in the copy): ${list(s.movedToDeleted)}.`);
  lines.push(`Company administrators: ${s.admins}.`);
  if (s.reAdded.length) lines.push(`People added back: ${list(s.reAdded)}.`);
  if (s.updated.length) lines.push(`Sign-in restored: ${list(s.updated)}.`);
  if (s.removed.length) lines.push(`Logins the earlier restore added, removed: ${list(s.removed)}.`);
  return (
    <div className="space-y-1">
      {lines.map((l, i) => <p key={i}>{l}</p>)}
      {[...s.unchanged, ...s.missing, ...s.adminsNotHere.map((a) => ({ ...a, reason: "a company administrator with no login here" })), ...s.kept.map((k) => ({ email: k.email, name: k.email, reason: k.reason }))].length > 0 && (
        <ul className="list-disc pl-5 text-slate-400">
          {s.unchanged.map((u, i) => <li key={`u${i}`}>{u.name} {u.email && <span className="text-slate-500">{u.email}</span>} · left as is ({u.reason})</li>)}
          {s.missing.map((u, i) => <li key={`m${i}`}>{u.name} {u.email && <span className="text-slate-500">{u.email}</span>} · {u.reason}</li>)}
          {s.adminsNotHere.map((u, i) => <li key={`a${i}`}>{u.name} {u.email && <span className="text-slate-500">{u.email}</span>} · a company administrator with no login here</li>)}
          {s.kept.map((k, i) => <li key={`k${i}`}>{k.email} · kept ({k.reason})</li>)}
        </ul>
      )}
    </div>
  );
}
