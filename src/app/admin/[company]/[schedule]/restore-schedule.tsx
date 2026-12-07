"use client";

import { useEffect, useRef, useState } from "react";
import { BASE_PATH } from "@/lib/base-path";
import { Button } from "@/components/ui/button";
import { ActionPanel, Field, FileField, inputClass } from "@/components/ui/field";
import { CONFIRM_WORD, SIGN_IN_RULES_SKIPPED } from "@/lib/backup/reminder";
import { useDirRequest } from "../../use-dir-request";
import { FormButtons } from "../../parts";

// Card #753 slice F: "Restore this schedule" on the admin schedule page, for the company's administrators and the
// Server Admins. From the schedule's own backup file, from the company backup (its part for this schedule), from
// the server backup (a Server Admin only), or from one of this schedule's safety copies. The route decides who may,
// before it reads the file, and again inside the restore.

type Copy = { name: string; bytes: number; madeAt: string };
export type ScheduleRestoreAnswer = { from: "schedule" | "company" | "server"; safetyFile: string | null; signInRulesSkipped: boolean };

const FROM: Record<ScheduleRestoreAnswer["from"], string> = {
  schedule: "the schedule's backup file",
  company: "its part of the company backup",
  server: "its part of the server backup",
};

/** What the panel says after a restore. */
export function scheduleRestoreText(name: string, r: ScheduleRestoreAnswer): string[] {
  const lines = [`${name} was restored from ${FROM[r.from]}.`];
  if (r.safetyFile) lines.push(`The schedule as it was just before is saved as the safety copy "${r.safetyFile}". Restoring it on this page puts that back.`);
  lines.push("The people of this schedule sign in again.");
  if (r.signInRulesSkipped) lines.push(SIGN_IN_RULES_SKIPPED);
  return lines;
}

export function RestoreSchedule({ schedule, isServerAdmin, onCancel }: { schedule: { id: string; name: string }; isServerAdmin: boolean; onCancel: () => void }) {
  const req = useDirRequest();
  const form = useRef<HTMLFormElement>(null);
  const [copies, setCopies] = useState<Copy[]>([]);
  const [source, setSource] = useState<string>("file"); // "file", or the name of a safety copy
  const [done, setDone] = useState<ScheduleRestoreAnswer | null>(null);
  const path = "/api/dir/schedules/backup-restore?scheduleId=" + encodeURIComponent(schedule.id);

  useEffect(() => {
    let live = true;
    void fetch(`${BASE_PATH}${path}`).then((r) => (r.ok ? r.json() : { copies: [] })).then((j: { copies?: Copy[] }) => {
      if (live) setCopies(j.copies ?? []);
    }).catch(() => { if (live) setCopies([]); });
    return () => { live = false; };
  }, [path]);

  async function restore() {
    const el = form.current;
    if (!el) return;
    const f = new FormData(el);
    if (source !== "file") { f.delete("file"); f.delete("keyfile"); f.set("saved", source); }
    const r = await req.upload(path, f);
    if (r) setDone(r as unknown as ScheduleRestoreAnswer);
  }

  if (done) {
    return (
      <ActionPanel title="Restore this schedule" data-restore-schedule-done="">
        <div role="status" className="space-y-2 rounded-md border border-emerald-700 p-4 text-sm text-slate-200">
          {scheduleRestoreText(schedule.name, done).map((l, i) => <p key={i}>{l}</p>)}
          <Button variant="primary" onClick={() => window.location.reload()}>Done</Button>
        </div>
      </ActionPanel>
    );
  }

  return (
    <ActionPanel title="Restore this schedule" data-restore-schedule-form="">
      <div className="space-y-2 text-sm text-slate-400">
        <p>
          Put {schedule.name} back as it was in a backup: the schedule&apos;s own backup file, your company&apos;s backup
          {isServerAdmin ? ", the server backup" : ""}, or one of the safety copies a restore leaves. This replaces the schedule&apos;s
          data and settings. Sign-ins and other schedules stay as they are, and everyone signed in to it is signed out.
        </p>
        <p>First, a safety copy of the schedule as it is now is saved on the server. Restoring that copy on this page undoes the restore.</p>
      </div>
      <form ref={form} className="space-y-4" onSubmit={(e) => { e.preventDefault(); void restore(); }}>
        <Field label="Restore from">
          <select className={inputClass} value={source} onChange={(e) => setSource(e.target.value)} data-restore-source="">
            <option value="file">A file from this computer</option>
            {copies.map((c) => <option key={c.name} value={c.name}>Safety copy of {new Date(c.madeAt).toLocaleString(undefined, { hourCycle: "h23" })}</option>)}
          </select>
        </Field>
        {source === "file" && <>
          <FileField label="Backup file" name="file" accept=".yosched-backup" required />
          <FileField label="Key file (automatic backups only)" name="keyfile" />
        </>}
        <Field label="Passphrase" hint={source === "file" ? undefined : "The passphrase typed for the restore that saved this copy."}><input name="passphrase" type="password" required autoComplete="off" className={inputClass} /></Field>
        <Field label={`Type ${CONFIRM_WORD} to replace this schedule's data`}>
          <input name="confirm" required autoComplete="off" className={inputClass} data-restore-confirm="" />
        </Field>
        {req.error && <p role="alert" className="text-sm text-red-300">{req.error}</p>}
        <FormButtons busy={req.busy} submit="Restore" onCancel={onCancel} variant="danger-solid" />
      </form>
    </ActionPanel>
  );
}
