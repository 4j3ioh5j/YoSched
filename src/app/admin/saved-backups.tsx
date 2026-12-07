"use client";

import { useEffect, useState } from "react";
import { BASE_PATH } from "@/lib/base-path";
import { Button, buttonClass } from "@/components/ui/button";
import { ActionPanel } from "@/components/ui/field";
import { formatWhen } from "./deleting";
import { ErrorLine } from "./parts";

// Card #727: the saved backup files of a deleted or erased schedule (server administrators), opened
// from the Deleted and Erased lists. Delete and erase leave these files on the server; each one
// downloads as it is (an encrypted backup a schedule's Backup page can restore).

export type SavedBackupFile = { name: string; bytes: number; modifiedAt: string };
export type SavedBackupsLoad = { ok: true; files: SavedBackupFile[] } | { ok: false; error: string };

const TRY_AGAIN = "That didn't work. Try again.";

export const savedBackupsKey = (scheduleId: string) => `backups:${scheduleId}` as const;
export const backupFileHref = (scheduleId: string, name: string) =>
  `${BASE_PATH}/api/dir/schedules/backups/file?scheduleId=${encodeURIComponent(scheduleId)}&name=${encodeURIComponent(name)}`;

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} bytes`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

const isFile = (f: unknown): f is SavedBackupFile => !!f && typeof (f as SavedBackupFile).name === "string"
  && typeof (f as SavedBackupFile).bytes === "number" && typeof (f as SavedBackupFile).modifiedAt === "string";

export async function fetchSavedBackups(scheduleId: string, fetchFn: (url: string, init?: RequestInit) => Promise<Response>): Promise<SavedBackupsLoad> {
  return fetchBackupList(`${BASE_PATH}/api/dir/schedules/backups?scheduleId=${encodeURIComponent(scheduleId)}`, fetchFn);
}

/** Card #796 S4b: one read of a folder's file list ({ files }), never a throw; only a well-formed answer counts. */
export async function fetchBackupList(url: string, fetchFn: (url: string, init?: RequestInit) => Promise<Response>): Promise<SavedBackupsLoad> {
  try {
    const res = await fetchFn(url, { method: "GET", cache: "no-store" });
    const json = await res.json().catch(() => ({})) as Record<string, unknown>;
    if (!res.ok) return { ok: false, error: typeof json.error === "string" ? json.error : TRY_AGAIN };
    return Array.isArray(json.files) && json.files.every(isFile) ? { ok: true, files: json.files } : { ok: false, error: TRY_AGAIN };
  } catch {
    return { ok: false, error: "The server couldn't be reached. Try again." };
  }
}

/** The panel's contents for one schedule: reading, the error, none, or each file with Download. */
export function SavedBackupsList({ scheduleId, name, load, zone, onClose }:
  { scheduleId: string; name: string; load: SavedBackupsLoad | null; zone: string; onClose: () => void }) {
  return (
    <ActionPanel title={`Saved backups of ${name}`} data-backups-panel={scheduleId}>
      <p className="text-sm text-slate-400">
        Backup files this server made for the schedule before it was deleted or erased. Each one downloads as it is; restore it into a schedule
        from that schedule&apos;s Backup page, with its passphrase or key file.
      </p>
      {load === null && <p className="text-sm text-slate-400" data-backups-loading="">Reading the saved backups…</p>}
      {load && !load.ok && <ErrorLine error={load.error} />}
      {load?.ok && load.files.length === 0 && <p className="text-sm text-slate-300">No saved backups for this schedule on this server.</p>}
      {load?.ok && load.files.length > 0 && (
        <ul className="divide-y divide-slate-700 rounded-lg border border-slate-700">
          {load.files.map((f) => (
            <li key={f.name} className="flex flex-wrap items-center justify-between gap-4 px-4 py-3 text-sm" data-backup-file={f.name}>
              <span>
                <span className="block text-slate-200">{formatWhen(f.modifiedAt, zone)} · {formatBytes(f.bytes)}</span>
                <span className="block break-all text-slate-500">{f.name}</span>
              </span>
              <a href={backupFileHref(scheduleId, f.name)} download="" className={buttonClass("secondary", "small")}>Download</a>
            </li>
          ))}
        </ul>
      )}
      <div><Button onClick={onClose}>Close</Button></div>
    </ActionPanel>
  );
}

/** The open panel: reads the list once; an answer after the panel closed is dropped. */
export function SavedBackupsPanel({ scheduleId, name, zone, onClose }: { scheduleId: string; name: string; zone: string; onClose: () => void }) {
  const [load, setLoad] = useState<SavedBackupsLoad | null>(null);
  useEffect(() => {
    let alive = true;
    void fetchSavedBackups(scheduleId, (u, i) => fetch(u, i)).then((r) => { if (alive) setLoad(r); });
    return () => { alive = false; };
  }, [scheduleId]);
  return <SavedBackupsList scheduleId={scheduleId} name={name} load={load} zone={zone} onClose={onClose} />;
}
