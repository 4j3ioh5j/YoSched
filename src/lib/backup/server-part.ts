import type { Db } from "./engine";
import { BackupFileError } from "./format";
import { parseAutoSettings } from "./auto";
import { SEEDED_COLUMNS } from "./server-rows";
import { isValidZone } from "../time-zone";

// Card #753 slice A: the server part of the logins backup (format 8): this server's permanent id and name,
// and its automatic backup's settings (the public half of the key only: the private key never exists on
// the server). Every server backup records the server it came from in `id`.
//   A restore by a signed-in server administrator brings back the name and the backup settings and keeps
//   this server's id. A first-run restore on a fresh install takes the id too: a reinstall becomes the same
//   server again. A file without this part (format 7 and older) leaves all of it as it is.

export type ServerBackupPart = {
  autoEnabled: boolean; autoTime: string; timeZone: string | null;
  keepDaily: number; keepWeekly: number; keepMonthly: number; keepSafety: number;
  publicKey: string | null; keyId: string | null; keyCreatedAt: string | null; verifiedAt: string | null;
  /** Card #796 (directory format 9 only): when a person last switched it on or off. */
  autoChosenAt?: string | null;
};
export type ServerPart = { id: string; name: string; backup: ServerBackupPart };

export const SERVER_ID_RE = /^[a-z0-9]{24}$/;
const BACKUP_KEYS = ["autoEnabled", "autoTime", "timeZone", "keepDaily", "keepWeekly", "keepMonthly", "keepSafety", "publicKey", "keyId", "keyCreatedAt", "verifiedAt"];
const DEFAULTS = { autoEnabled: false, autoTime: "02:00", keepDaily: 7, keepWeekly: 4, keepMonthly: 12, keepSafety: 10, publicKey: null, keyId: null, keyCreatedAt: null, verifiedAt: null };

function fail(message: string): never { throw new BackupFileError(message); }
const isoOrNull = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : v === null || v === undefined ? null : String(v));

type Row = Record<string, unknown>;

/** The server part, or null where the directory has no such table yet. A pure read: where the server's
 *  backup rows were never made, the values ensureServerBackupRows WOULD make (the first schedule's
 *  settings, else the defaults), so a backup is the same whichever runs first. */
export async function readServerPart(db: Db, o: { withChosen?: boolean } = {}): Promise<ServerPart | null> {
  const t = (await db.query<{ t: string | null }>(`SELECT to_regclass('yosched_dir."server_backup_settings"')::text AS t`))[0]?.t;
  if (!t) return null;
  const ident = (await db.query<{ id: string; name: string }>(`SELECT "serverId" AS id, "serverName" AS name FROM yosched_dir."server_settings" WHERE "id" = 'default'`))[0];
  if (!ident) return null;
  let row: Row | undefined = (await db.query<Row>(`SELECT * FROM yosched_dir."server_backup_settings" WHERE "id" = 'default'`))[0];
  if (!row) {
    const [{ b, p }] = await db.query<{ b: string | null; p: string | null }>(`SELECT to_regclass('public."backup_settings"')::text AS b, to_regclass('public."scheduling_preferences"')::text AS p`);
    const zone = p ? (await db.query<{ z: string | null }>(`SELECT "timeZone" AS z FROM public."scheduling_preferences" ORDER BY "id" LIMIT 1`))[0]?.z ?? null : null;
    const seeded = b ? (await db.query<Row>(`SELECT ${SEEDED_COLUMNS.map((c) => `"${c}"`).join(", ")} FROM public."backup_settings" WHERE "id" = 'default'`))[0] : undefined;
    row = { ...DEFAULTS, ...(seeded ?? {}), timeZone: zone };
  }
  const backup: ServerBackupPart = {
    autoEnabled: row.autoEnabled === true, autoTime: String(row.autoTime), timeZone: (row.timeZone as string | null) ?? null,
    keepDaily: Number(row.keepDaily), keepWeekly: Number(row.keepWeekly), keepMonthly: Number(row.keepMonthly), keepSafety: Number(row.keepSafety),
    publicKey: (row.publicKey as string | null) ?? null, keyId: (row.keyId as string | null) ?? null,
    keyCreatedAt: isoOrNull(row.keyCreatedAt), verifiedAt: isoOrNull(row.verifiedAt),
    ...(o.withChosen ? { autoChosenAt: isoOrNull(row.autoChosenAt) } : {}),
  };
  return { id: ident.id, name: ident.name, backup };
}

const isIso = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v));
const strOrNull = (v: unknown) => v === null || typeof v === "string";

/** Format 8 must carry the server part, exactly; older formats must not. */
export function validateServerPart(p: { format: number; server?: unknown }): void {
  const has = Object.prototype.hasOwnProperty.call(p, "server") && p.server !== undefined;
  if (p.format < 8) {
    if (has) fail("The backup file's contents are not in the expected shape");
    return;
  }
  const s = p.server as Record<string, unknown> | undefined;
  if (!has || !s || typeof s !== "object" || Array.isArray(s)) fail("The backup's server part is missing");
  if (Object.keys(s!).sort().join() !== "backup,id,name") fail("The backup's server part is damaged");
  if (typeof s!.id !== "string" || !SERVER_ID_RE.test(s!.id)) fail("The backup's server id is damaged");
  if (typeof s!.name !== "string" || !s!.name.trim() || s!.name.trim().length > 100 || s!.name !== s!.name.trim()) fail("The backup's server name is damaged");
  const b = s!.backup as Record<string, unknown>;
  const keys = p.format >= 9 ? [...BACKUP_KEYS, "autoChosenAt"] : BACKUP_KEYS; // card #796
  if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).sort().join() !== [...keys].sort().join()) fail("The backup's server backup settings are damaged");
  if (p.format >= 9 && !(b.autoChosenAt === null || isIso(b.autoChosenAt))) fail("The backup's server backup settings are damaged");
  if (!parseAutoSettings(b).ok || typeof b.autoEnabled !== "boolean") fail("The backup's server backup settings are damaged");
  if (!(b.timeZone === null || (typeof b.timeZone === "string" && isValidZone(b.timeZone)))) fail("The backup's server time zone is damaged");
  if (!strOrNull(b.publicKey) || !strOrNull(b.keyId) || (b.publicKey === null) !== (b.keyId === null)) fail("The backup's server backup key is damaged");
  if (!(b.keyCreatedAt === null || isIso(b.keyCreatedAt)) || !(b.verifiedAt === null || isIso(b.verifiedAt))) fail("The backup's server backup key is damaged");
  if (b.autoEnabled && (!b.publicKey || !b.verifiedAt)) fail("The backup's server backup settings are damaged");
}

/** Set the server's name and backup settings from the file (a key waiting to be checked is dropped: it
 *  must be made again). adoptId: a first-run restore takes the file's id. In the caller's transaction,
 *  which holds the restore's locks. */
export async function restoreServerPart(db: Db, payload: { format: number; server?: ServerPart }, o: { adoptId: boolean }): Promise<void> {
  if (payload.format < 8 || !payload.server) return;
  const s = payload.server;
  const b = s.backup;
  await db.exec(`INSERT INTO yosched_dir."server_backup_settings" ("id", "updatedAt") VALUES ('default', now()) ON CONFLICT ("id") DO NOTHING`);
  const n = await db.exec(`UPDATE yosched_dir."server_backup_settings" SET "autoEnabled" = $1, "autoTime" = $2, "timeZone" = $3, "keepDaily" = $4,
    "keepWeekly" = $5, "keepMonthly" = $6, "keepSafety" = $7, "publicKey" = $8, "keyId" = $9, "keyCreatedAt" = ($10::timestamptz AT TIME ZONE 'UTC'), "verifiedAt" = ($11::timestamptz AT TIME ZONE 'UTC'),
    "pendingPublicKey" = NULL, "pendingKeyId" = NULL, "pendingKeyCreatedAt" = NULL, "autoChosenAt" = ($12::timestamptz AT TIME ZONE 'UTC'), "updatedAt" = now() WHERE "id" = 'default'`,
  b.autoEnabled, b.autoTime, b.timeZone, b.keepDaily, b.keepWeekly, b.keepMonthly, b.keepSafety, b.publicKey, b.keyId, b.keyCreatedAt, b.verifiedAt,
  payload.format >= 9 ? b.autoChosenAt ?? null : null); // card #796: an older file never says it was chosen
  if (n !== 1) throw new Error("Restore check failed for server_backup_settings");
  const m = o.adoptId
    ? await db.exec(`UPDATE yosched_dir."server_settings" SET "serverName" = $1, "serverId" = $2, "updatedAt" = now() WHERE "id" = 'default'`, s.name, s.id)
    : await db.exec(`UPDATE yosched_dir."server_settings" SET "serverName" = $1, "updatedAt" = now() WHERE "id" = 'default'`, s.name);
  if (m !== 1) throw new Error("Restore check failed for server_settings: no settings row");
}
