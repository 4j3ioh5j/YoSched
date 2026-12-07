import type { Db } from "./engine";
import { BackupFileError } from "./format";
import { parsePublicAddress, publicAddress } from "../public-address";

// Card #613 slice 2: the server's backup (directory format 10) carries the list of other servers on its Admin
// home. A logins restore and a first-run restore replace the list with the file's; an older file leaves it as it
// is. An entry with this server's own address is left out and counted (a backup made on another server may list
// this one). The restore takes the list's lock last, after the logins and the company backup tables; a writer
// takes it after the actor's login and the epoch (dirWrite), so the two never wait on each other in a cycle.

export const OTHER_SERVERS_FORMAT = 10;
const MAX_ENTRIES = 200; // the list's own cap (MAX_OTHER_SERVERS)
const KEYS = ["address", "createdAt", "id", "name"];
export type OtherServerEntry = { id: string; name: string; address: string; createdAt: string };

export const OTHER_SERVERS_RESTORE_LOCK_SQL = `LOCK TABLE yosched_dir."other_servers" IN EXCLUSIVE MODE`;

const fail = (m: string): never => { throw new BackupFileError(m); };
const isIso = (v: unknown) => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));

/** The list, by id, or null where the directory has no such table yet (an older schema). */
export async function readOtherServersPart(db: Db): Promise<OtherServerEntry[] | null> {
  const [{ t }] = await db.query<{ t: string | null }>(`SELECT to_regclass('yosched_dir."other_servers"')::text AS t`);
  if (!t) return null;
  const rows = await db.query<{ id: string; name: string; address: string; createdAt: Date | string }>(
    `SELECT "id", "name", "address", "createdAt" FROM yosched_dir."other_servers" ORDER BY "id"`);
  return rows.map((r) => ({ id: r.id, name: r.name, address: r.address, createdAt: (r.createdAt instanceof Date ? r.createdAt : new Date(`${r.createdAt}Z`)).toISOString() }));
}

/** Format 10 must carry the list, exactly; older formats must not. */
export function validateOtherServersPart(p: { format: number; otherServers?: unknown }): void {
  const has = Object.prototype.hasOwnProperty.call(p, "otherServers") && p.otherServers !== undefined;
  if (p.format < OTHER_SERVERS_FORMAT) {
    if (has) fail("The backup file's contents are not in the expected shape");
    return;
  }
  if (!has || !Array.isArray(p.otherServers)) fail("The backup's list of other servers is missing");
  const list = p.otherServers as unknown[];
  if (list.length > MAX_ENTRIES) fail("The backup's list of other servers is damaged");
  const ids = new Set<string>();
  const addresses = new Set<string>();
  for (const raw of list) {
    const r = raw as Record<string, unknown>;
    if (!r || typeof r !== "object" || Array.isArray(r) || Object.keys(r).sort().join() !== KEYS.join()) fail("The backup's list of other servers is damaged");
    if (typeof r.id !== "string" || !r.id || r.id.length > 64) fail("The backup's list of other servers is damaged");
    if (typeof r.name !== "string" || !r.name || r.name !== r.name.trim() || r.name.length > 100) fail("The backup's list of other servers is damaged");
    if (typeof r.address !== "string" || parsePublicAddress(r.address)?.origin !== r.address) fail("The backup's list of other servers is damaged");
    if (!isIso(r.createdAt)) fail("The backup's list of other servers is damaged");
    if (ids.has(r.id as string) || addresses.has(r.address as string)) fail("The backup lists one server twice");
    ids.add(r.id as string); addresses.add(r.address as string);
  }
}

/** Replace the list with the file's (format 10 only), leaving out this server's own address. In the caller's
 *  transaction, which holds the restore's locks; this takes the list's, last. */
export async function restoreOtherServersPart(db: Db, payload: { format: number; otherServers?: OtherServerEntry[] }): Promise<{ skipped: number }> {
  if (payload.format < OTHER_SERVERS_FORMAT || !payload.otherServers) return { skipped: 0 };
  await db.exec(OTHER_SERVERS_RESTORE_LOCK_SQL);
  const own = publicAddress()?.origin ?? null;
  const keep = payload.otherServers.filter((r) => r.address !== own);
  await db.exec(`DELETE FROM yosched_dir."other_servers"`);
  if (keep.length) {
    await db.exec(`INSERT INTO yosched_dir."other_servers" ("id", "name", "address", "createdAt", "updatedAt")
      SELECT x."id", x."name", x."address", (x."createdAt"::timestamptz AT TIME ZONE 'UTC'), now()
      FROM json_to_recordset($1::json) AS x("id" text, "name" text, "address" text, "createdAt" text)`, JSON.stringify(keep));
  }
  return { skipped: payload.otherServers.length - keep.length };
}
