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
// Card #719 slice 2b (format 7): erased companies and schedules (tombstones) ride the file in their own
// list, `erased`, which only reserves addresses: it carries no storage name, link or administrator. A
// restore inserts the tombstones this server lacks (insertTombstones) and never renames, flags or
// revives a tombstone here; an entity erased in the file but live here stays live (erase needs its own
// confirmation).

import type { Db } from "./engine";
import { BackupConflictError, BackupFileError } from "./format";
import type { DirectoryPayload } from "./directory";
import { isUniqueViolation } from "@/lib/directory/db-errors";

/** Card #719 (format 6): deletedAt (ISO, or null) on every company and schedule, deletedWithCompany on
 *  every schedule. Absent in format 5 (an older file: nothing is deleted). */
export type DirectoryMeta = {
  companies: { id: string; slug: string; name: string; deletedAt?: string | null }[];
  schedules: { id: string; companyId: string; slug: string; name: string; schemaName: string; deletedAt?: string | null; deletedWithCompany?: boolean }[];
  companyAddresses: { slug: string; companyId: string; live: boolean }[];
  scheduleAddresses: { companyId: string; slug: string; scheduleId: string; live: boolean }[];
  /** Card #719 slice 2b: required in format 7, absent before. */
  erased?: ErasedMeta;
};
/** Card #719 slice 2b (format 7): the tombstones. Companies and schedules erased for good, with every
 *  address they own (live and retired; an entity's live one is its slug). Times are ISO, never null. */
export type ErasedMeta = {
  companies: { id: string; slug: string; name: string; deletedAt: string; erasedAt: string }[];
  schedules: { id: string; companyId: string; slug: string; name: string; deletedAt: string; deletedWithCompany: boolean; erasedAt: string }[];
  companyAddresses: { slug: string; companyId: string }[];
  scheduleAddresses: { companyId: string; slug: string; scheduleId: string }[];
};
/** The first schedule's fixed id: the only one whose tables are in schema public. */
export const FIRST_SCHEDULE_ID = "smain0000000000000000000";
import { COMPANY_ONLY_RESERVED, RESERVED_SEGMENTS, SCHEDULE_ONLY_RESERVED, SLUG_RE } from "@/lib/address";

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
  // Card #719 slice 2b: the tombstones (an erased schedule under an active company or under an erased one)
  // and every address they own. deletedAt falls back to erasedAt (an older build may have cleared it).
  const erasedCompanies = await db.query<{ id: string; slug: string; name: string; deletedAt: unknown; erasedAt: unknown }>(
    `SELECT "id", "slug", "name", coalesce("deletedAt", "erasedAt") AS "deletedAt", "erasedAt" FROM yosched_dir."companies" WHERE "status" = 'erased' ORDER BY "id"`);
  const erasedSchedules = await db.query<{ id: string; companyId: string; slug: string; name: string; deletedAt: unknown; deletedWithCompany: boolean; erasedAt: unknown }>(
    `SELECT "id", "companyId", "slug", "name", coalesce("deletedAt", "erasedAt") AS "deletedAt", "deletedWithCompany", "erasedAt" FROM yosched_dir."schedules" WHERE "status" = 'erased' ORDER BY "id"`);
  const erased: ErasedMeta = {
    companies: erasedCompanies.map((c) => ({ id: c.id, slug: c.slug, name: c.name, deletedAt: iso(c.deletedAt)!, erasedAt: iso(c.erasedAt)! })),
    schedules: erasedSchedules.map((x) => ({ id: x.id, companyId: x.companyId, slug: x.slug, name: x.name, deletedAt: iso(x.deletedAt)!, deletedWithCompany: x.deletedWithCompany === true, erasedAt: iso(x.erasedAt)! })),
    companyAddresses: await db.query(`SELECT a."slug", a."companyId" FROM yosched_dir."company_addresses" a
      JOIN yosched_dir."companies" c ON c."id" = a."companyId" AND c."status" = 'erased' ORDER BY a."slug"`),
    scheduleAddresses: await db.query(`SELECT a."companyId", a."slug", a."scheduleId" FROM yosched_dir."schedule_addresses" a
      JOIN yosched_dir."schedules" s ON s."id" = a."scheduleId" AND s."status" = 'erased' ORDER BY a."companyId", a."slug"`),
  };
  return {
    erased,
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

/** Card #733: an address this YoSched keeps for its own pages (/admin, /admin/server; slice 2:
 *  /<company>/schedules). A file from an older YoSched where a company or schedule USES one is refused
 *  before anything is written, so none is ever hidden behind those pages. An OLD (retired) one is kept
 *  as it is: it still forwards old links (/server/<schedule>, /<company>/schedules/<page>), and a rename
 *  on the old server leaves exactly that, so the advice below works. */
const reservedCompanyAddress = (slug: string) => RESERVED_SEGMENTS.has(slug) || COMPANY_ONLY_RESERVED.has(slug);
const RESERVED_IN_FILE = "The backup has a company whose web address is now reserved by YoSched (admin or server). Rename that company on the old server (bring it back first if it was deleted), make a new logins backup and use that one. Nothing was changed.";
const RESERVED_SCHEDULE_IN_FILE = "The backup has a schedule whose web address is now reserved by YoSched (schedules). Rename that schedule on the old server (bring it back first if it was deleted), make a new logins backup and use that one. Nothing was changed.";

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
    || Object.keys(d).length !== (p.format >= 7 ? 5 : 4)) fail("The backup's companies and schedules are missing");
  // Card #719 slice 2b: format 7 carries the tombstones (`erased`); earlier formats must not.
  const hasErased = Object.prototype.hasOwnProperty.call(d, "erased");
  if (p.format >= 7 ? !hasErased : hasErased) fail("The backup's companies and schedules are missing");
  const companies = new Map<string, string>(); // id → slug
  const companySlugs = new Set<string>();
  const flags = p.format >= 6;
  const deletedCompanies = new Set<string>();
  for (const x of d!.companies) {
    const c = exactKeys(x, flags ? { id: "string", slug: "string", name: "string", deletedAt: "time" } : { id: "string", slug: "string", name: "string" }, "companies");
    if (c.deletedAt) deletedCompanies.add(c.id as string);
    if (companies.has(c.id as string) || companySlugs.has(c.slug as string)) fail("The backup repeats a company");
    if (!SLUG_RE.test(c.slug as string) || !(c.name as string).trim()) fail("The backup's companies are damaged");
    if (reservedCompanyAddress(c.slug as string)) fail(RESERVED_IN_FILE);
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
    if (SCHEDULE_ONLY_RESERVED.has(s.slug as string)) fail(RESERVED_SCHEDULE_IN_FILE);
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
    if (a.live && reservedCompanyAddress(a.slug as string)) fail(RESERVED_IN_FILE);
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
    if (a.live && SCHEDULE_ONLY_RESERVED.has(a.slug as string)) fail(RESERVED_SCHEDULE_IN_FILE);
    scKeys.add(key);
    if (a.live) {
      if (liveSchedule.has(a.scheduleId as string)) fail("The backup gives a schedule two addresses");
      liveSchedule.set(a.scheduleId as string, a.slug as string);
    }
  }
  for (const [id, s] of schedules) if (liveSchedule.get(id) !== s.slug) fail("The backup's addresses don't match its schedules");
  if (p.format >= 7) validateErased(p, d!.erased, { companies, schedules, coKeys, scKeys });
}

/** Card #719 slice 2b: the tombstones of a format-7 file, whole and consistent with the live lists. */
function validateErased(p: DirectoryPayload, e: unknown, live: {
  companies: Map<string, string>; schedules: Map<string, { companyId: string; slug: string }>; coKeys: Set<string>; scKeys: Set<string>;
}): void {
  const damaged = "The backup's erased companies and schedules are damaged";
  if (!isObj(e) || Object.keys(e).length !== 4 || !Array.isArray(e.companies) || !Array.isArray(e.schedules)
    || !Array.isArray(e.companyAddresses) || !Array.isArray(e.scheduleAddresses)) fail(damaged);
  const x = e as ErasedMeta;
  const set = (v: unknown) => typeof v === "string" && v.length > 0; // "time" also allows null: tombstones need both times
  const companies = new Map<string, string>(); // id → slug
  for (const r of x.companies) {
    const c = exactKeys(r, { id: "string", slug: "string", name: "string", deletedAt: "time", erasedAt: "time" }, "erased companies");
    const id = c.id as string;
    if (!set(c.deletedAt) || !set(c.erasedAt) || !SLUG_RE.test(c.slug as string) || !(c.name as string).trim()) fail(damaged);
    if (companies.has(id) || live.companies.has(id)) fail("The backup lists a company as erased and not erased");
    companies.set(id, c.slug as string);
  }
  const schedules = new Map<string, { companyId: string; slug: string }>();
  for (const r of x.schedules) {
    const s = exactKeys(r, { id: "string", companyId: "string", slug: "string", name: "string", deletedAt: "time", deletedWithCompany: "boolean", erasedAt: "time" }, "erased schedules");
    const id = s.id as string;
    if (!set(s.deletedAt) || !set(s.erasedAt) || !SLUG_RE.test(s.slug as string) || !(s.name as string).trim()) fail(damaged);
    if (!/^[a-z0-9]{1,38}$/.test(id) || id === FIRST_SCHEDULE_ID) fail("The backup's erased schedules are damaged (the first schedule is never erased)");
    if (schedules.has(id) || live.schedules.has(id)) fail("The backup lists a schedule as erased and not erased");
    const co = s.companyId as string;
    if (!live.companies.has(co) && !companies.has(co)) fail("The backup names an erased schedule of a company it doesn't have");
    schedules.set(id, { companyId: co, slug: s.slug as string });
  }
  // Every schedule under an erased company is erased (an erased schedule may belong to a live company).
  for (const s of live.schedules.values()) if (companies.has(s.companyId)) fail("The backup has a schedule that isn't erased in an erased company");
  const coSlugs = new Map<string, Set<string>>();
  for (const r of x.companyAddresses) {
    const a = exactKeys(r, { slug: "string", companyId: "string" }, "erased addresses");
    if (!companies.has(a.companyId as string)) fail("The backup has an erased address of a company it doesn't list as erased");
    if (!SLUG_RE.test(a.slug as string)) fail(damaged);
    if (live.coKeys.has(a.slug as string)) fail("The backup repeats an address");
    live.coKeys.add(a.slug as string);
    (coSlugs.get(a.companyId as string) ?? coSlugs.set(a.companyId as string, new Set()).get(a.companyId as string)!).add(a.slug as string);
  }
  const scSlugs = new Map<string, Set<string>>();
  for (const r of x.scheduleAddresses) {
    const a = exactKeys(r, { companyId: "string", slug: "string", scheduleId: "string" }, "erased addresses");
    const owner = schedules.get(a.scheduleId as string);
    if (!owner || owner.companyId !== a.companyId) fail("The backup has an erased address of a schedule it doesn't list as erased");
    if (!SLUG_RE.test(a.slug as string)) fail(damaged);
    const key = JSON.stringify([a.companyId, a.slug]);
    if (live.scKeys.has(key)) fail("The backup repeats an address");
    live.scKeys.add(key);
    (scSlugs.get(a.scheduleId as string) ?? scSlugs.set(a.scheduleId as string, new Set()).get(a.scheduleId as string)!).add(a.slug as string);
  }
  for (const [id, slug] of companies) if (!coSlugs.get(id)?.has(slug)) fail("The backup's addresses don't match its erased companies");
  for (const [id, s] of schedules) if (!scSlugs.get(id)?.has(s.slug)) fail("The backup's addresses don't match its erased schedules");
  // A tombstone carries no administrator and no link.
  if ((p.companyAdmins ?? []).some((a) => companies.has(a.companyId))) fail("The backup names an administrator of an erased company");
  if ((p.schedules ?? []).some((id) => schedules.has(id))) fail("The backup links rows of an erased schedule");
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
  /** Card #719 slice 2b: file companies and schedules that were erased on this server (left as they are). */
  erasedEntities: number;
  /** Card #719 slice 2b: tombstones of the file added here (their addresses now stay reserved). */
  reserved: number;
  /** Card #719 slice 2b: erased in the file, but here and not erased (kept as they are). */
  erasedInFileKeptHere: number;
};

export const ADDRESS_INVARIANT = "After this restore a company or schedule would not have exactly one current address. Nothing was changed.";

/** Merge the file's names and addresses (format 5 and 6; earlier formats change nothing), and (card #719)
 *  set the deleted flags (format 6; format 5: none deleted). In the
 *  caller's transaction, which holds the directory locks (lockDirectoryMeta, then the address tables). */
export async function restoreDirectoryMeta(db: Db, payload: DirectoryPayload): Promise<MetaRestoreResult> {
  const out: MetaRestoreResult = { renamed: 0, keptAddresses: 0, skippedAddresses: 0, skippedEntities: 0, erasedEntities: 0, reserved: 0, erasedInFileKeptHere: 0 };
  if (payload.format < 5 || !payload.directory) return out;
  const d = payload.directory;
  const coHere = new Map((await db.query<{ id: string; slug: string; name: string; status: string }>(`SELECT "id", "slug", "name", "status" FROM yosched_dir."companies"`)).map((r) => [r.id, r]));
  const scHere = new Map((await db.query<{ id: string; companyId: string; slug: string; name: string; status: string }>(`SELECT "id", "companyId", "slug", "name", "status" FROM yosched_dir."schedules"`)).map((r) => [r.id, r]));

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

  // 2 and 3. Names, and the file's address where it is this entity's own here. Card #719 slice 2b: a
  // tombstone here keeps its name and address (only step 1's reservations may grow), and is counted.
  for (const c of d.companies) {
    const here = coHere.get(c.id);
    if (!here) { out.skippedEntities++; continue; }
    if (here.status === "erased") { out.erasedEntities++; continue; }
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
    if (here.status === "erased") { out.erasedEntities++; continue; }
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
    if (!coHere.has(c.id) || c.id === first?.companyId || coHere.get(c.id)!.status === "erased") continue; // card #719 2b: never a tombstone
    await db.exec(`UPDATE yosched_dir."companies" SET "deletedAt" = $2::timestamptz, "updatedAt" = now() WHERE "id" = $1 AND "deletedAt" IS DISTINCT FROM $2::timestamptz`,
      c.id, c.deletedAt ?? null);
  }
  for (const s of d.schedules) {
    if (!scHere.has(s.id) || s.id === first?.id || scHere.get(s.id)!.status === "erased") continue; // card #719 2b: never a tombstone
    await db.exec(`UPDATE yosched_dir."schedules" SET "deletedAt" = $2::timestamptz, "deletedWithCompany" = $3, "updatedAt" = now()
      WHERE "id" = $1 AND ("deletedAt" IS DISTINCT FROM $2::timestamptz OR "deletedWithCompany" IS DISTINCT FROM $3)`,
      s.id, s.deletedAt ?? null, s.deletedWithCompany === true && !!s.deletedAt);
  }
  // Codex r1 (#4690): schedules here that the file doesn't name keep their own flags, so the merge can leave
  // a mix no backup accepts. Make it whole, as a delete would have: (a) "deleted with its company" under a
  // company that isn't deleted: still deleted, now on its own (it shows in the Deleted list); (b) a schedule
  // that isn't deleted, under a deleted company: deleted with it (the company's Restore brings it back).
  // Card #719 slice 2b: a tombstone's flags are never changed here (it stays as it was erased), and one
  // whose deletedAt an older build cleared gets it back (erased means deleted).
  await db.exec(`UPDATE yosched_dir."schedules" SET "deletedAt" = coalesce("deletedAt", "erasedAt"), "updatedAt" = now() WHERE "status" = 'erased' AND "deletedAt" IS NULL`);
  await db.exec(`UPDATE yosched_dir."companies" SET "deletedAt" = coalesce("deletedAt", "erasedAt"), "updatedAt" = now() WHERE "status" = 'erased' AND "deletedAt" IS NULL`);
  await db.exec(`UPDATE yosched_dir."schedules" s SET "deletedWithCompany" = false, "updatedAt" = now()
    WHERE s."status" <> 'erased' AND s."deletedWithCompany" AND NOT EXISTS (SELECT 1 FROM yosched_dir."companies" c WHERE c."id" = s."companyId" AND c."deletedAt" IS NOT NULL)`);
  await db.exec(`UPDATE yosched_dir."schedules" s SET "deletedAt" = c."deletedAt", "deletedWithCompany" = true, "updatedAt" = now()
    FROM yosched_dir."companies" c
    WHERE c."id" = s."companyId" AND c."deletedAt" IS NOT NULL AND s."deletedAt" IS NULL AND s."schemaName" <> 'public' AND s."status" <> 'erased'`);

  // Card #719 slice 2b (format 7): the file's tombstones this server lacks (their parent here).
  if (d.erased) {
    const t = await insertTombstones(db, d.erased);
    out.reserved += t.reserved; out.erasedInFileKeptHere += t.erasedInFileKeptHere;
    out.skippedAddresses += t.skippedAddresses; out.skippedEntities += t.skipped.length;
  }

  // 4. Every company and schedule: exactly one live address, equal to its slug.
  await assertAddressInvariant(db);
  return out;
}

export type TombstoneResult = {
  /** Tombstones inserted (an erased company or schedule this server lacked: its addresses are reserved now). */
  reserved: number;
  /** Erased in the file, here and not erased: left as they are (their free old addresses still added). */
  erasedInFileKeptHere: number;
  /** Addresses of the file's tombstones held here by another company or schedule (this server's stays). */
  skippedAddresses: number;
  /** Tombstones not inserted, and why. */
  skipped: { kind: "company" | "schedule"; id: string; name: string; reason: string }[];
};

/** One insert in a savepoint of its own: false when an address (or id) is taken here (a unique key). */
async function tryExec(db: Db, sql: string, ...params: unknown[]): Promise<boolean> {
  await db.exec("SAVEPOINT tombstone");
  try {
    await db.exec(sql, ...params);
    await db.exec("RELEASE SAVEPOINT tombstone");
    return true;
  } catch (e) {
    await db.exec("ROLLBACK TO SAVEPOINT tombstone");
    if (isUniqueViolation(e)) return false;
    throw e;
  }
}

/** Card #719 slice 2b: insert the tombstones of a format-7 file that this server lacks, so their addresses
 *  stay reserved here too. Idempotent. Takes NO lock of its own: the caller holds at least ROW EXCLUSIVE on
 *  schedules, companies, schedule_addresses and company_addresses (a logins restore holds EXCLUSIVE and the
 *  address locks; rebuild Tx1 its REBUILD_TX1_LOCKS). A concurrent claim is met by the unique keys: each
 *  tombstone (its row and its live address) and each retired address is inserted in a savepoint of its own,
 *  and a conflict skips it and counts it.
 *  - absent here, parent here (a schedule's company active or erased): inserted 'erased' with its addresses
 *    (the live one by the claim trigger, the rest retired), where free; a taken live address skips it;
 *  - absent here, parent not here: skipped (a rebuild that recreates the company inserts it then);
 *  - here (erased, or not: an older copy of the server; never erased by a restore, counted): its free old
 *    addresses are added for it, retired. A schedule's storage area is never created. */
export async function insertTombstones(db: Db, erased: ErasedMeta): Promise<TombstoneResult> {
  const out: TombstoneResult = { reserved: 0, erasedInFileKeptHere: 0, skippedAddresses: 0, skipped: [] };
  const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const key = (companyId: string, slug: string) => JSON.stringify([companyId, slug]);
  const coHere = new Map((await db.query<{ id: string; status: string }>(`SELECT "id", "status" FROM yosched_dir."companies"`)).map((r) => [r.id, r.status]));
  const scHere = new Map((await db.query<{ id: string; status: string; companyId: string }>(`SELECT "id", "status", "companyId" FROM yosched_dir."schedules"`)).map((r) => [r.id, r]));
  const coOwner = new Map((await db.query<{ slug: string; companyId: string }>(`SELECT "slug", "companyId" FROM yosched_dir."company_addresses"`)).map((r) => [r.slug, r.companyId]));
  const scOwner = new Map((await db.query<{ companyId: string; slug: string; scheduleId: string }>(`SELECT "companyId", "slug", "scheduleId" FROM yosched_dir."schedule_addresses"`)).map((r) => [key(r.companyId, r.slug), r.scheduleId]));

  const addCompanyAddress = async (companyId: string, slug: string) => {
    const owner = coOwner.get(slug);
    if (owner === companyId) return;
    if (owner !== undefined || !(await tryExec(db, `INSERT INTO yosched_dir."company_addresses" ("slug", "companyId", "live") VALUES ($1, $2, false)`, slug, companyId))) { out.skippedAddresses++; return; }
    coOwner.set(slug, companyId);
  };
  const addScheduleAddress = async (scheduleId: string, companyId: string, slug: string) => {
    const owner = scOwner.get(key(companyId, slug));
    if (owner === scheduleId) return;
    if (owner !== undefined || !(await tryExec(db, `INSERT INTO yosched_dir."schedule_addresses" ("companyId", "slug", "scheduleId", "live") VALUES ($1, $2, $3, false)`, companyId, slug, scheduleId))) { out.skippedAddresses++; return; }
    scOwner.set(key(companyId, slug), scheduleId);
  };

  for (const c of [...erased.companies].sort(byId)) {
    const mine = erased.companyAddresses.filter((a) => a.companyId === c.id).map((a) => a.slug).sort();
    const st = coHere.get(c.id);
    if (st !== undefined) {
      if (st !== "erased") out.erasedInFileKeptHere++;
      for (const slug of mine) await addCompanyAddress(c.id, slug);
      continue;
    }
    if (coOwner.has(c.slug) || !(await tryExec(db,
      `INSERT INTO yosched_dir."companies" ("id", "slug", "name", "status", "deletedAt", "erasedAt", "updatedAt") VALUES ($1, $2, $3, 'erased', $4::timestamptz, $5::timestamptz, now())`,
      c.id, c.slug, c.name, c.deletedAt, c.erasedAt))) {
      out.skipped.push({ kind: "company", id: c.id, name: c.name, reason: "its address is taken here" });
      continue;
    }
    out.reserved++; coHere.set(c.id, "erased"); coOwner.set(c.slug, c.id);
    for (const slug of mine) if (slug !== c.slug) await addCompanyAddress(c.id, slug);
  }

  for (const s of [...erased.schedules].sort(byId)) {
    const mine = erased.scheduleAddresses.filter((a) => a.scheduleId === s.id && a.companyId === s.companyId).map((a) => a.slug).sort();
    const here = scHere.get(s.id);
    if (here) {
      if (here.status !== "erased") out.erasedInFileKeptHere++;
      if (here.companyId !== s.companyId) { out.skippedAddresses += mine.length; continue; }
      for (const slug of mine) await addScheduleAddress(s.id, s.companyId, slug);
      continue;
    }
    const co = coHere.get(s.companyId);
    if (co !== "active" && co !== "erased") {
      out.skipped.push({ kind: "schedule", id: s.id, name: s.name, reason: co === undefined ? "its company isn't on this server" : "its company is here but not in use" });
      continue;
    }
    if (!/^[a-z0-9]{1,38}$/.test(s.id) || s.id === FIRST_SCHEDULE_ID) throw new BackupFileError("The backup's erased schedules are damaged");
    if (scOwner.has(key(s.companyId, s.slug)) || !(await tryExec(db,
      `INSERT INTO yosched_dir."schedules" ("id", "companyId", "slug", "name", "schemaName", "status", "deletedAt", "deletedWithCompany", "erasedAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, 'erased', $6::timestamptz, $7, $8::timestamptz, now())`,
      s.id, s.companyId, s.slug, s.name, `s_${s.id}`, s.deletedAt, s.deletedWithCompany === true, s.erasedAt))) {
      out.skipped.push({ kind: "schedule", id: s.id, name: s.name, reason: "its address is taken here" });
      continue;
    }
    out.reserved++; scHere.set(s.id, { id: s.id, status: "erased", companyId: s.companyId }); scOwner.set(key(s.companyId, s.slug), s.id);
    for (const slug of mine) if (slug !== s.slug) await addScheduleAddress(s.id, s.companyId, slug);
  }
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
