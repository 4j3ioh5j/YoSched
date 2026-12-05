// Card #683: the names and addresses of companies and schedules in the logins backup (format 5).
//
// A restore MERGES addresses and never releases one: every address a company or schedule ever had
// stays reserved for it, so a browser tab left open on an old address can never reach another.
//   1. Each file address whose owner exists here (by id): a key absent here is added, retired; a
//      key held here by the same owner is kept; a key held here by another owner stays with that
//      owner (this server wins) and the file row is dropped and counted.
//   2. Each file company and schedule that exists here takes the file's name, and the file's live
//      address only when, after step 1, that address is its own here (an ordinary update: the
//      trigger retires the one it leaves). Otherwise it keeps its address, and that is counted.
//   3. File entries this server doesn't have are skipped and counted (rebuilding them is card #686).
//   4. Every company and schedule must end with exactly one live address, equal to its slug; else
//      the restore fails and nothing changes.

import type { Db } from "./engine";
import { BackupConflictError, BackupFileError } from "./format";
import type { DirectoryPayload } from "./directory";

/** Card #719 (format 6): deletedAt (ISO, or null) on every company and schedule, deletedWithCompany on
 *  every schedule. Absent in format 5 (an older file: nothing is deleted). */
export type DirectoryMeta = {
  companies: { id: string; slug: string; name: string; deletedAt?: string | null }[];
  schedules: { id: string; companyId: string; slug: string; name: string; schemaName: string; deletedAt?: string | null; deletedWithCompany?: boolean }[];
  companyAddresses: { slug: string; companyId: string; live: boolean }[];
  scheduleAddresses: { companyId: string; slug: string; scheduleId: string; live: boolean }[];
};
/** The first schedule's fixed id: the only one whose tables are in schema public. */
export const FIRST_SCHEDULE_ID = "smain0000000000000000000";
import { SLUG_RE } from "@/lib/address";

const fail = (m: string): never => { throw new BackupFileError(m); };

/** The names and addresses, or null where the directory has no address tables yet. */
export async function readDirectoryMeta(db: Db): Promise<DirectoryMeta | null> {
  const [{ t }] = await db.query<{ t: string | null }>(`SELECT to_regclass('yosched_dir."schedule_addresses"')::text AS t`);
  if (!t) return null;
  // Card #719: deleted companies and schedules are in the file too (status unchanged), with their flags.
  const iso = (d: unknown): string | null => (d === null || d === undefined ? null : (d instanceof Date ? d : new Date(String(d))).toISOString());
  const companies = await db.query<{ id: string; slug: string; name: string; deletedAt: unknown }>(
    `SELECT "id", "slug", "name", "deletedAt" FROM yosched_dir."companies" WHERE "status" = 'active' ORDER BY "id"`);
  const schedules = await db.query<{ id: string; companyId: string; slug: string; name: string; schemaName: string; deletedAt: unknown; deletedWithCompany: boolean }>(
    `SELECT s."id", s."companyId", s."slug", s."name", s."schemaName", s."deletedAt", s."deletedWithCompany" FROM yosched_dir."schedules" s
      JOIN yosched_dir."companies" c ON c."id" = s."companyId" AND c."status" = 'active' WHERE s."status" = 'ready' ORDER BY s."id"`);
  return {
    companies: companies.map((c) => ({ id: c.id, slug: c.slug, name: c.name, deletedAt: iso(c.deletedAt) })),
    schedules: schedules.map((x) => ({ id: x.id, companyId: x.companyId, slug: x.slug, name: x.name, schemaName: x.schemaName, deletedAt: iso(x.deletedAt), deletedWithCompany: x.deletedWithCompany === true })),
    companyAddresses: await db.query(`SELECT a."slug", a."companyId", a."live" FROM yosched_dir."company_addresses" a
      JOIN yosched_dir."companies" c ON c."id" = a."companyId" AND c."status" = 'active' ORDER BY a."slug"`),
    scheduleAddresses: await db.query(`SELECT a."companyId", a."slug", a."scheduleId", a."live" FROM yosched_dir."schedule_addresses" a
      JOIN yosched_dir."schedules" s ON s."id" = a."scheduleId" AND s."status" = 'ready'
      JOIN yosched_dir."companies" c ON c."id" = s."companyId" AND c."status" = 'active' ORDER BY a."companyId", a."slug"`),
  };
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
/** "time": an ISO timestamp or null (card #719's deletedAt). */
function exactKeys(x: unknown, keys: Record<string, "string" | "boolean" | "time">, what: string): Record<string, unknown> {
  if (!isObj(x)) fail(`The backup's ${what} are damaged`);
  const o = x as Record<string, unknown>;
  const ks = Object.keys(o);
  const ok = (k: string) => keys[k] === "time"
    ? o[k] === null || (typeof o[k] === "string" && ISO_RE.test(o[k] as string) && !Number.isNaN(Date.parse(o[k] as string)))
    : typeof o[k] === keys[k];
  if (ks.length !== Object.keys(keys).length || ks.some((k) => !(k in keys) || !ok(k))) fail(`The backup's ${what} are damaged`);
  return o;
}
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

/** Format 5 must carry the names and addresses, whole and consistent; earlier formats must not. Card #719:
 *  format 6 also carries the deleted flags (and 5 must not); a schedule deleted with its company needs its
 *  company deleted and itself deleted. */
export function validateDirectoryMeta(p: DirectoryPayload): void {
  const has = Object.prototype.hasOwnProperty.call(p, "directory") && p.directory !== undefined;
  if (p.format < 5) {
    if (has) fail("The backup file's contents are not in the expected shape");
    return;
  }
  const d = p.directory as DirectoryMeta | undefined;
  if (!has || !isObj(d) || !Array.isArray(d.companies) || !Array.isArray(d.schedules) || !Array.isArray(d.companyAddresses) || !Array.isArray(d.scheduleAddresses)
    || Object.keys(d).length !== 4) fail("The backup's companies and schedules are missing");
  const companies = new Map<string, string>(); // id → slug
  const companySlugs = new Set<string>();
  const flags = p.format >= 6;
  const deletedCompanies = new Set<string>();
  for (const x of d!.companies) {
    const c = exactKeys(x, flags ? { id: "string", slug: "string", name: "string", deletedAt: "time" } : { id: "string", slug: "string", name: "string" }, "companies");
    if (c.deletedAt) deletedCompanies.add(c.id as string);
    if (companies.has(c.id as string) || companySlugs.has(c.slug as string)) fail("The backup repeats a company");
    if (!SLUG_RE.test(c.slug as string) || !(c.name as string).trim()) fail("The backup's companies are damaged");
    companies.set(c.id as string, c.slug as string); companySlugs.add(c.slug as string);
  }
  const schedules = new Map<string, { companyId: string; slug: string }>();
  const scheduleKeys = new Set<string>();
  const schemas = new Set<string>();
  for (const x of d!.schedules) {
    const s = exactKeys(x, flags
      ? { id: "string", companyId: "string", slug: "string", name: "string", schemaName: "string", deletedAt: "time", deletedWithCompany: "boolean" }
      : { id: "string", companyId: "string", slug: "string", name: "string", schemaName: "string" }, "schedules");
    if (s.deletedWithCompany === true && (!s.deletedAt || !deletedCompanies.has(s.companyId as string))) fail("The backup's schedules are damaged (deleted with a company that isn't)");
    const id = s.id as string;
    const key = JSON.stringify([s.companyId, s.slug]);
    if (schedules.has(id) || scheduleKeys.has(key) || schemas.has(s.schemaName as string)) fail("The backup repeats a schedule");
    if (!companies.has(s.companyId as string)) fail("The backup names a schedule of a company it doesn't have");
    if (!SLUG_RE.test(s.slug as string) || !(s.name as string).trim()) fail("The backup's schedules are damaged");
    // Only the first schedule's tables are in public; every other one's in s_<its id> (card #686 rebuilds
    // a missing schedule under exactly that name).
    const sn = s.schemaName as string;
    if (!/^[a-z0-9]{1,38}$/.test(id) || sn !== (id === FIRST_SCHEDULE_ID ? "public" : `s_${id}`)) fail("The backup's schedules are damaged (a schedule's storage name)");
    schedules.set(id, { companyId: s.companyId as string, slug: s.slug as string }); scheduleKeys.add(key); schemas.add(s.schemaName as string);
  }
  const liveCompany = new Map<string, string>();
  const coKeys = new Set<string>();
  for (const x of d!.companyAddresses) {
    const a = exactKeys(x, { slug: "string", companyId: "string", live: "boolean" }, "addresses");
    if (coKeys.has(a.slug as string)) fail("The backup repeats an address");
    if (!companies.has(a.companyId as string)) fail("The backup has an address of a company it doesn't have");
    if (!SLUG_RE.test(a.slug as string)) fail("The backup's addresses are damaged");
    coKeys.add(a.slug as string);
    if (a.live) {
      if (liveCompany.has(a.companyId as string)) fail("The backup gives a company two addresses");
      liveCompany.set(a.companyId as string, a.slug as string);
    }
  }
  for (const [id, slug] of companies) if (liveCompany.get(id) !== slug) fail("The backup's addresses don't match its companies");
  const liveSchedule = new Map<string, string>();
  const scKeys = new Set<string>();
  for (const x of d!.scheduleAddresses) {
    const a = exactKeys(x, { companyId: "string", slug: "string", scheduleId: "string", live: "boolean" }, "addresses");
    const key = JSON.stringify([a.companyId, a.slug]);
    if (scKeys.has(key)) fail("The backup repeats an address");
    const owner = schedules.get(a.scheduleId as string);
    if (!owner || owner.companyId !== a.companyId) fail("The backup has an address of a schedule it doesn't have");
    if (!SLUG_RE.test(a.slug as string)) fail("The backup's addresses are damaged");
    scKeys.add(key);
    if (a.live) {
      if (liveSchedule.has(a.scheduleId as string)) fail("The backup gives a schedule two addresses");
      liveSchedule.set(a.scheduleId as string, a.slug as string);
    }
  }
  for (const [id, s] of schedules) if (liveSchedule.get(id) !== s.slug) fail("The backup's addresses don't match its schedules");
}

export type MetaRestoreResult = {
  /** Companies and schedules whose name or address the restore changed. */
  renamed: number;
  /** File companies and schedules that kept their address here (another one holds the file's). */
  keptAddresses: number;
  /** File addresses held here by another company or schedule (this server's stays). */
  skippedAddresses: number;
  /** File companies and schedules this server doesn't have (not recreated: card #686). */
  skippedEntities: number;
};

export const ADDRESS_INVARIANT = "After this restore a company or schedule would not have exactly one current address. Nothing was changed.";

/** Merge the file's names and addresses (format 5 and 6; earlier formats change nothing), and (card #719)
 *  set the deleted flags (format 6; format 5: none deleted). In the
 *  caller's transaction, which holds the directory locks (lockDirectoryMeta, then the address tables). */
export async function restoreDirectoryMeta(db: Db, payload: DirectoryPayload): Promise<MetaRestoreResult> {
  const out: MetaRestoreResult = { renamed: 0, keptAddresses: 0, skippedAddresses: 0, skippedEntities: 0 };
  if (payload.format < 5 || !payload.directory) return out;
  const d = payload.directory;
  const coHere = new Map((await db.query<{ id: string; slug: string; name: string }>(`SELECT "id", "slug", "name" FROM yosched_dir."companies"`)).map((r) => [r.id, r]));
  const scHere = new Map((await db.query<{ id: string; companyId: string; slug: string; name: string }>(`SELECT "id", "companyId", "slug", "name" FROM yosched_dir."schedules"`)).map((r) => [r.id, r]));

  // 1. Merge the addresses whose owner is here.
  const coOwner = new Map((await db.query<{ slug: string; companyId: string }>(`SELECT "slug", "companyId" FROM yosched_dir."company_addresses"`)).map((r) => [r.slug, r.companyId]));
  for (const a of d.companyAddresses) {
    if (!coHere.has(a.companyId)) continue; // counted with its company below
    const owner = coOwner.get(a.slug);
    if (owner === undefined) {
      await db.exec(`INSERT INTO yosched_dir."company_addresses" ("slug", "companyId", "live") VALUES ($1, $2, false)`, a.slug, a.companyId);
      coOwner.set(a.slug, a.companyId);
    } else if (owner !== a.companyId) out.skippedAddresses++;
  }
  const key = (companyId: string, slug: string) => JSON.stringify([companyId, slug]);
  const scOwner = new Map((await db.query<{ companyId: string; slug: string; scheduleId: string }>(`SELECT "companyId", "slug", "scheduleId" FROM yosched_dir."schedule_addresses"`)).map((r) => [key(r.companyId, r.slug), r.scheduleId]));
  for (const a of d.scheduleAddresses) {
    const here = scHere.get(a.scheduleId);
    if (!here) continue;
    if (here.companyId !== a.companyId) { out.skippedAddresses++; continue; }
    const owner = scOwner.get(key(a.companyId, a.slug));
    if (owner === undefined) {
      await db.exec(`INSERT INTO yosched_dir."schedule_addresses" ("companyId", "slug", "scheduleId", "live") VALUES ($1, $2, $3, false)`, a.companyId, a.slug, a.scheduleId);
      scOwner.set(key(a.companyId, a.slug), a.scheduleId);
    } else if (owner !== a.scheduleId) out.skippedAddresses++;
  }

  // 2 and 3. Names, and the file's address where it is this entity's own here.
  for (const c of d.companies) {
    const here = coHere.get(c.id);
    if (!here) { out.skippedEntities++; continue; }
    const slug = coOwner.get(c.slug) === c.id ? c.slug : here.slug;
    if (slug !== c.slug) out.keptAddresses++;
    if (slug !== here.slug || c.name !== here.name) {
      await db.exec(`UPDATE yosched_dir."companies" SET "name" = $2, "slug" = $3, "updatedAt" = now() WHERE "id" = $1`, c.id, c.name, slug);
      out.renamed++;
    }
  }
  for (const s of d.schedules) {
    const here = scHere.get(s.id);
    if (!here) { out.skippedEntities++; continue; }
    const slug = here.companyId === s.companyId && scOwner.get(key(s.companyId, s.slug)) === s.id ? s.slug : here.slug;
    if (slug !== s.slug) out.keptAddresses++;
    if (slug !== here.slug || s.name !== here.name) {
      await db.exec(`UPDATE yosched_dir."schedules" SET "name" = $2, "slug" = $3, "updatedAt" = now() WHERE "id" = $1`, s.id, s.name, slug);
      out.renamed++;
    }
  }

  // Card #719: the deleted flags of each file company and schedule here (format 5: nothing is deleted).
  // Never on the first schedule or its company: they can't be deleted (the database refuses it too).
  const first = (await db.query<{ id: string; companyId: string }>(`SELECT "id", "companyId" FROM yosched_dir."schedules" WHERE "schemaName" = 'public'`))[0];
  for (const c of d.companies) {
    if (!coHere.has(c.id) || c.id === first?.companyId) continue;
    await db.exec(`UPDATE yosched_dir."companies" SET "deletedAt" = $2::timestamptz, "updatedAt" = now() WHERE "id" = $1 AND "deletedAt" IS DISTINCT FROM $2::timestamptz`,
      c.id, c.deletedAt ?? null);
  }
  for (const s of d.schedules) {
    if (!scHere.has(s.id) || s.id === first?.id) continue;
    await db.exec(`UPDATE yosched_dir."schedules" SET "deletedAt" = $2::timestamptz, "deletedWithCompany" = $3, "updatedAt" = now()
      WHERE "id" = $1 AND ("deletedAt" IS DISTINCT FROM $2::timestamptz OR "deletedWithCompany" IS DISTINCT FROM $3)`,
      s.id, s.deletedAt ?? null, s.deletedWithCompany === true && !!s.deletedAt);
  }
  // Codex r1 (#4690): schedules here that the file doesn't name keep their own flags, so the merge can leave
  // a mix no backup accepts. Make it whole, as a delete would have: (a) "deleted with its company" under a
  // company that isn't deleted: still deleted, now on its own (it shows in the Deleted list); (b) a schedule
  // that isn't deleted, under a deleted company: deleted with it (the company's Restore brings it back).
  await db.exec(`UPDATE yosched_dir."schedules" s SET "deletedWithCompany" = false, "updatedAt" = now()
    WHERE s."deletedWithCompany" AND NOT EXISTS (SELECT 1 FROM yosched_dir."companies" c WHERE c."id" = s."companyId" AND c."deletedAt" IS NOT NULL)`);
  await db.exec(`UPDATE yosched_dir."schedules" s SET "deletedAt" = c."deletedAt", "deletedWithCompany" = true, "updatedAt" = now()
    FROM yosched_dir."companies" c
    WHERE c."id" = s."companyId" AND c."deletedAt" IS NOT NULL AND s."deletedAt" IS NULL AND s."schemaName" <> 'public'`);

  // 4. Every company and schedule: exactly one live address, equal to its slug.
  await assertAddressInvariant(db);
  return out;
}

/** Card #683: the invariant every restore ends on. Throws BackupConflictError (the caller's
 *  transaction rolls back) when a company or schedule lacks exactly one live address equal to its slug. */
export async function assertAddressInvariant(db: Db): Promise<void> {
  const [{ bad }] = await db.query<{ bad: number }>(`SELECT (
      (SELECT count(*) FROM yosched_dir."companies" c WHERE
        (SELECT count(*) FROM yosched_dir."company_addresses" a WHERE a."companyId" = c."id" AND a."live") <> 1
        OR NOT EXISTS (SELECT 1 FROM yosched_dir."company_addresses" a WHERE a."companyId" = c."id" AND a."live" AND a."slug" = c."slug"))
    + (SELECT count(*) FROM yosched_dir."schedules" s WHERE
        (SELECT count(*) FROM yosched_dir."schedule_addresses" a WHERE a."scheduleId" = s."id" AND a."live") <> 1
        OR NOT EXISTS (SELECT 1 FROM yosched_dir."schedule_addresses" a WHERE a."scheduleId" = s."id" AND a."live" AND a."companyId" = s."companyId" AND a."slug" = s."slug"))
    )::int AS bad`);
  if (bad > 0) throw new BackupConflictError(ADDRESS_INVARIANT);
}

/** Card #683: the directory's own lock order, taken FIRST by every restore (before the schedule
 *  tables): every directory write starts on the schedules table too (SHARE, or ROW EXCLUSIVE), so
 *  none of them can hold a later lock while the restore waits here. EXCLUSIVE keeps plain reads
 *  running (the schedule list, the server-admins check). */
export async function lockDirectoryMeta(db: Db): Promise<void> {
  await db.exec(`LOCK TABLE yosched_dir."schedules" IN EXCLUSIVE MODE`);
  await db.exec(`LOCK TABLE yosched_dir."companies" IN EXCLUSIVE MODE`);
}

/** Card #683: the address tables, after the schedule tables and before the logins. */
export async function lockAddresses(db: Db): Promise<void> {
  const [{ t }] = await db.query<{ t: string | null }>(`SELECT to_regclass('yosched_dir."schedule_addresses"')::text AS t`);
  if (!t) return;
  await db.exec(`LOCK TABLE yosched_dir."schedule_addresses" IN ACCESS EXCLUSIVE MODE`);
  await db.exec(`LOCK TABLE yosched_dir."company_addresses" IN ACCESS EXCLUSIVE MODE`);
}
