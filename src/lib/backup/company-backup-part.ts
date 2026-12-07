import type { Db } from "./engine";
import { BackupFileError } from "./format";
import { isValidZone } from "../time-zone";

// Card #796 slice 1: each company's own backup key (public half) and automatic backup settings ride the
// server's backup (directory format 9), as the server's own key and settings do (format 8). A key waiting
// to be checked is left out (it must be made again), and so is how the backups are going (status).
//   Restore: the file's rows replace this server's for every company the file lists that is here (a fresh
//   install's rebuild adds them for each company it makes again). A file without this part (format 8 and
//   older) leaves them as they are; on a fresh install there are none, so nothing was ever chosen.

export type CompanyBackupKeyRow = { companyId: string; publicKey: string; keyId: string; keyCreatedAt: string; verifiedAt: string | null };
export type CompanyBackupSettingsRow = {
  companyId: string; autoEnabled: boolean; autoChosenAt: string | null; autoTime: string | null; timeZone: string | null;
  keepDaily: number; keepWeekly: number; keepMonthly: number;
};
export type CompanyBackupPart = { keys: CompanyBackupKeyRow[]; settings: CompanyBackupSettingsRow[] };

export const COMPANY_BACKUP_FORMAT = 9;
const KEY_COLS = ["companyId", "publicKey", "keyId", "keyCreatedAt", "verifiedAt"] as const;
const SETTINGS_COLS = ["companyId", "autoEnabled", "autoChosenAt", "autoTime", "timeZone", "keepDaily", "keepWeekly", "keepMonthly"] as const;
const BOUNDS = { keepDaily: [1, 366], keepWeekly: [0, 520], keepMonthly: [0, 240] } as const;

const fail = (m: string): never => { throw new BackupFileError(m); };
const iso = (v: unknown): string | null => (v === null || v === undefined ? null : (v instanceof Date ? v : new Date(String(v))).toISOString());
const isIso = (v: unknown) => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));
const isoOrNull = (v: unknown) => v === null || isIso(v);

/** The part, or null where the directory has no such tables yet (an older database). Companies in use
 *  only (deleted ones too): an erased company's rows are never carried. */
export async function readCompanyBackupPart(db: Db): Promise<CompanyBackupPart | null> {
  const [{ k, s }] = await db.query<{ k: string | null; s: string | null }>(
    `SELECT to_regclass('yosched_dir."company_backup_keys"')::text AS k, to_regclass('yosched_dir."company_backup_settings"')::text AS s`);
  if (!k || !s) return null;
  const keys = await db.query<Record<string, unknown>>(`SELECT b."companyId", b."publicKey", b."keyId", b."keyCreatedAt", b."verifiedAt"
    FROM yosched_dir."company_backup_keys" b JOIN yosched_dir."companies" c ON c."id" = b."companyId" AND c."status" = 'active'
    WHERE b."publicKey" IS NOT NULL ORDER BY b."companyId"`);
  const settings = await db.query<Record<string, unknown>>(`SELECT b."companyId", b."autoEnabled", b."autoChosenAt", b."autoTime", b."timeZone", b."keepDaily", b."keepWeekly", b."keepMonthly"
    FROM yosched_dir."company_backup_settings" b JOIN yosched_dir."companies" c ON c."id" = b."companyId" AND c."status" = 'active' ORDER BY b."companyId"`);
  return {
    keys: keys.map((r) => ({ companyId: String(r.companyId), publicKey: String(r.publicKey), keyId: String(r.keyId), keyCreatedAt: iso(r.keyCreatedAt)!, verifiedAt: iso(r.verifiedAt) })),
    settings: settings.map((r) => ({
      companyId: String(r.companyId), autoEnabled: r.autoEnabled === true, autoChosenAt: iso(r.autoChosenAt),
      autoTime: (r.autoTime as string | null) ?? null, timeZone: (r.timeZone as string | null) ?? null,
      keepDaily: Number(r.keepDaily), keepWeekly: Number(r.keepWeekly), keepMonthly: Number(r.keepMonthly),
    })),
  };
}

const exactKeys = (o: unknown, cols: readonly string[]) => !!o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).sort().join() === [...cols].sort().join();

/** Format 9 must carry the part, exactly, for companies the file lists; older formats must not. */
export function validateCompanyBackupPart(p: { format: number; companyBackup?: unknown; directory?: { companies: { id: string }[] } }): void {
  const has = Object.prototype.hasOwnProperty.call(p, "companyBackup") && p.companyBackup !== undefined;
  if (p.format < COMPANY_BACKUP_FORMAT) {
    if (has) fail("The backup file's contents are not in the expected shape");
    return;
  }
  const part = p.companyBackup as Record<string, unknown> | undefined;
  if (!has || !exactKeys(part, ["keys", "settings"]) || !Array.isArray(part!.keys) || !Array.isArray(part!.settings)) fail("The backup's company backup settings are missing");
  const companies = new Set((p.directory?.companies ?? []).map((c) => c.id));
  const seenKeys = new Set<string>();
  for (const r of part!.keys as Record<string, unknown>[]) {
    if (!exactKeys(r, KEY_COLS) || typeof r.companyId !== "string" || !companies.has(r.companyId) || seenKeys.has(r.companyId)) fail("The backup's company backup keys are damaged");
    seenKeys.add(r.companyId as string);
    if (typeof r.publicKey !== "string" || !r.publicKey || r.publicKey.length > 200 || typeof r.keyId !== "string" || !/^[0-9a-f]{16}$/.test(r.keyId)
      || !isIso(r.keyCreatedAt) || !isoOrNull(r.verifiedAt)) fail("The backup's company backup keys are damaged");
  }
  const seen = new Set<string>();
  for (const r of part!.settings as Record<string, unknown>[]) {
    if (!exactKeys(r, SETTINGS_COLS) || typeof r.companyId !== "string" || !companies.has(r.companyId) || seen.has(r.companyId)) fail("The backup's company backup settings are damaged");
    seen.add(r.companyId as string);
    if (typeof r.autoEnabled !== "boolean" || !isoOrNull(r.autoChosenAt)
      || !(r.autoTime === null || (typeof r.autoTime === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(r.autoTime)))
      || !(r.timeZone === null || (typeof r.timeZone === "string" && isValidZone(r.timeZone)))) fail("The backup's company backup settings are damaged");
    for (const [k, [lo, hi]] of Object.entries(BOUNDS)) {
      const v = r[k];
      if (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi) fail("The backup's company backup settings are damaged");
    }
  }
}

/** The table locks, in the order every writer of these tables takes them (after the directory's companies). */
export async function lockCompanyBackupTables(db: Db, mode: "ROW EXCLUSIVE" | "EXCLUSIVE"): Promise<void> {
  await db.exec(`LOCK TABLE yosched_dir."company_backup_keys" IN ${mode} MODE`);
  await db.exec(`LOCK TABLE yosched_dir."company_backup_settings" IN ${mode} MODE`);
}

/** Put the file's rows back for the companies in `only` (default: every company the file lists, in
 *  directory.companies, that is here and in use). A company's rows are replaced whole: a company with no key in the file has none after.
 *  In the caller's transaction, which holds the restore's locks (and these tables', see above). */
export async function restoreCompanyBackupPart(db: Db, payload: { format: number; companyBackup?: CompanyBackupPart; directory?: { companies: { id: string }[] } }, only?: Set<string>): Promise<{ companies: number }> {
  if (payload.format < COMPANY_BACKUP_FORMAT || !payload.companyBackup) return { companies: 0 };
  const part = payload.companyBackup;
  // Review #5291: every company the file LISTS is covered, so one with no rows in the file has none after.
  const fileIds = [...new Set((payload.directory?.companies ?? []).map((c) => c.id))];
  const here = new Set((await db.query<{ id: string }>(`SELECT "id" FROM yosched_dir."companies" WHERE "status" = 'active' AND "id" = ANY($1::text[])`, fileIds)).map((r) => r.id));
  const ids = [...here].filter((id) => !only || only.has(id)).sort();
  if (!ids.length) return { companies: 0 };
  await db.exec(`DELETE FROM yosched_dir."company_backup_keys" WHERE "companyId" = ANY($1::text[])`, ids);
  await db.exec(`DELETE FROM yosched_dir."company_backup_settings" WHERE "companyId" = ANY($1::text[])`, ids);
  const keep = new Set(ids);
  const keys = part.keys.filter((r) => keep.has(r.companyId));
  const settings = part.settings.filter((r) => keep.has(r.companyId));
  if (keys.length) {
    await db.exec(`INSERT INTO yosched_dir."company_backup_keys" ("companyId", "publicKey", "keyId", "keyCreatedAt", "verifiedAt", "updatedAt")
      SELECT x."companyId", x."publicKey", x."keyId", (x."keyCreatedAt"::timestamptz AT TIME ZONE 'UTC'), (x."verifiedAt"::timestamptz AT TIME ZONE 'UTC'), now()
      FROM json_to_recordset($1::json) AS x("companyId" text, "publicKey" text, "keyId" text, "keyCreatedAt" text, "verifiedAt" text)`, JSON.stringify(keys));
  }
  if (settings.length) {
    await db.exec(`INSERT INTO yosched_dir."company_backup_settings" ("companyId", "autoEnabled", "autoChosenAt", "autoTime", "timeZone", "keepDaily", "keepWeekly", "keepMonthly", "updatedAt")
      SELECT x."companyId", x."autoEnabled", (x."autoChosenAt"::timestamptz AT TIME ZONE 'UTC'), x."autoTime", x."timeZone", x."keepDaily", x."keepWeekly", x."keepMonthly", now()
      FROM json_to_recordset($1::json) AS x("companyId" text, "autoEnabled" boolean, "autoChosenAt" text, "autoTime" text, "timeZone" text, "keepDaily" int, "keepWeekly" int, "keepMonthly" int)`, JSON.stringify(settings));
  }
  return { companies: ids.length };
}
