import { constants as fsc } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { dirPrisma } from "@/lib/directory/client";
import { scheduleBackupDir } from "./service";

// Card #727: the saved backup files of a deleted or erased schedule, for a server administrator to
// download. Delete and erase never touch a schedule's backup folder, but no schedule route serves a
// deleted or erased schedule, so these read the folder directly. Only for a schedule that is deleted
// (its own or its company's deletedAt) or erased, never the first schedule (its folder is the backup
// root). The folder comes from the directory row's id, never from request text; a name is served only
// when the folder's own listing holds it, as a regular file (no symlinks, folders or .partial files).

export const BACKUP_EXT = ".yosched-backup";

export class SavedBackupsError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = "SavedBackupsError"; }
}

export const NO_SUCH_SCHEDULE = "That schedule isn't on this server.";
export const NOT_DELETED = "Only a deleted or erased schedule's saved backups are listed here. Open the schedule to see its backups.";
export const FIRST_SCHEDULE = "The server's first schedule can't be deleted; its backups are on its own Backup page.";
export const NO_SUCH_FILE = "That backup file isn't there.";

export type SavedBackup = { name: string; bytes: number; modifiedAt: string };

async function folderOf(scheduleId: string): Promise<string> {
  const s = await dirPrisma().schedule.findUnique({
    where: { id: scheduleId },
    select: { id: true, schemaName: true, status: true, deletedAt: true, company: { select: { deletedAt: true, status: true } } },
  });
  if (!s) throw new SavedBackupsError(NO_SUCH_SCHEDULE, 404);
  if (s.schemaName === "public") throw new SavedBackupsError(FIRST_SCHEDULE, 409);
  const gone = s.status === "erased" || s.company.status === "erased" || s.deletedAt !== null || s.company.deletedAt !== null;
  if (!gone) throw new SavedBackupsError(NOT_DELETED, 409);
  return scheduleBackupDir({ id: s.id, schemaName: s.schemaName });
}

async function listFolder(dir: string): Promise<SavedBackup[]> {
  const d = await lstat(dir).catch((e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return null; throw e; });
  if (!d || !d.isDirectory()) return []; // missing, or not a real folder (a symlink is never followed)
  const out: SavedBackup[] = [];
  for (const name of await readdir(dir)) {
    if (!name.endsWith(BACKUP_EXT)) continue;
    const st = await lstat(path.join(dir, name)).catch(() => null);
    if (!st || !st.isFile()) continue;
    out.push({ name, bytes: st.size, modifiedAt: st.mtime.toISOString() });
  }
  return out.sort((a, b) => (a.modifiedAt === b.modifiedAt ? b.name.localeCompare(a.name) : a.modifiedAt < b.modifiedAt ? 1 : -1));
}

/** The schedule's saved backup files, newest first. */
export async function savedBackupsOf(scheduleId: string): Promise<SavedBackup[]> {
  return listFolder(await folderOf(scheduleId));
}

/** One listed file, opened without following a symlink. The caller streams it and closes it. */
export async function openSavedBackup(scheduleId: string, name: string): Promise<{ name: string; bytes: number; stream: ReadableStream<Uint8Array> }> {
  const dir = await folderOf(scheduleId);
  const listed = (await listFolder(dir)).find((f) => f.name === name);
  if (!listed) throw new SavedBackupsError(NO_SUCH_FILE, 404);
  const fh = await open(path.join(dir, listed.name), fsc.O_RDONLY | fsc.O_NOFOLLOW).catch(() => null);
  if (!fh) throw new SavedBackupsError(NO_SUCH_FILE, 404);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new SavedBackupsError(NO_SUCH_FILE, 404);
    if (st.size === 0) { await fh.close(); return { name: listed.name, bytes: 0, stream: new ReadableStream({ start(c) { c.close(); } }) }; }
    // Exactly the bytes the length header promises; the read stream closes the file at its end or on error.
    const rs = fh.createReadStream({ start: 0, end: st.size - 1, autoClose: true });
    return { name: listed.name, bytes: st.size, stream: Readable.toWeb(rs) as ReadableStream<Uint8Array> };
  } catch (e) {
    await fh.close();
    throw e;
  }
}
