import { dirPrisma } from "./client";
import { SCHEMA_NAME_RE } from "./db-url";

// Card #612: the list of schedules on this server, read from the directory and kept for a few
// seconds (every database call resolves its schedule, so the list must be cheap to consult).

/** Card #686: "rebuilding" is a schedule a rebuild from a logins backup made and has not finished (Resume or Discard). */
/** Card #719 slice 2b: "erased" is a tombstone (its storage area dropped; its addresses stay reserved). */
export type ScheduleStatus = "provisioning" | "rebuilding" | "ready" | "failed" | "archived" | "erased";
/** deleted (card #719): the schedule or its company is deleted. Its status is unchanged underneath, so the
 *  readers that must still see it (migrations, directory writes, backups, first-run counts) do; every
 *  reader that shows or opens schedules skips it. Absent = not deleted. erased (card #719 slice 2b): the
 *  schedule (or its company) was erased for good; deleted is true too. Absent = not erased. */
/** moved (card #613 slice 3c): the company was switched to another server (where it went); absent = not switched. */
export type ScheduleRow = { id: string; companyId: string; companySlug: string; slug: string; name: string; schemaName: string; status: ScheduleStatus; deleted?: boolean; erased?: boolean;
  moved?: { toName: string; toAddress: string; toCompanySlug: string } };

export const SCHEDULE_LIST_TTL_MS = 5_000;

type Loader = () => Promise<ScheduleRow[]>;
/** gen (card #683): bumped by forgetScheduleList; a load stores its rows only while it is current. */
type CacheState = { rows: ScheduleRow[] | null; at: number; inflight: Promise<ScheduleRow[]> | null; loader: Loader | null; gen: number };
const KEY = Symbol.for("yosched.scheduleDirectory");
function state(): CacheState {
  const g = globalThis as unknown as Record<symbol, CacheState | undefined>;
  return (g[KEY] ??= { rows: null, at: 0, inflight: null, loader: null, gen: 0 });
}

async function loadFromDirectory(): Promise<ScheduleRow[]> {
  const rows = await dirPrisma().schedule.findMany({
    select: { id: true, companyId: true, slug: true, name: true, schemaName: true, status: true, deletedAt: true, company: { select: { slug: true, deletedAt: true, status: true } } },
    orderBy: { createdAt: "asc" },
  });
  // Card #613 slice 3c: the switched companies (company_moves with movedAt set; no relation, read apart).
  const moved = new Map((await dirPrisma().companyMove.findMany({ where: { movedAt: { not: null } }, select: { companyId: true, toName: true, toAddress: true, toCompanySlug: true } }))
    .map((m) => [m.companyId, { toName: m.toName, toAddress: m.toAddress, toCompanySlug: m.toCompanySlug as string }]));
  // A row whose schema name breaks the rule is never used (it would reach SQL unquoted).
  return rows
    .filter((r) => SCHEMA_NAME_RE.test(r.schemaName) && r.schemaName !== "yosched_dir")
    .map(({ company, deletedAt, ...r }) => {
      // Card #719 slice 2b: an erased row is deleted too, even if an older build cleared its deletedAt.
      const erased = r.status === "erased" || company.status === "erased";
      const m = moved.get(r.companyId);
      return { ...r, companySlug: company.slug, deleted: erased || deletedAt !== null || company.deletedAt !== null, erased, ...(m ? { moved: m } : {}) };
    }) as ScheduleRow[];
}

/** Every schedule on this server, any status. */
export async function listSchedules(opts: { fresh?: boolean } = {}): Promise<ScheduleRow[]> {
  const st = state();
  if (!opts.fresh && st.rows && Date.now() - st.at < SCHEDULE_LIST_TTL_MS) return st.rows;
  if (!opts.fresh && st.inflight) return st.inflight; // a fresh read never joins a load that began before it
  const load = st.loader ?? loadFromDirectory;
  const gen = st.gen ?? 0;
  const p = load().then(
    (rows) => { if ((st.gen ?? 0) === gen) { st.rows = rows; st.at = Date.now(); } return rows; },
  ).finally(() => { if (st.inflight === p) st.inflight = null; });
  st.inflight = p;
  return p;
}

/** Card #683: a schedule's or a company's address changed (a rename, a restore). Forget the list
 *  now, so the next request reads the directory again; a load that began before this call can
 *  no longer store its (stale) rows. */
export function forgetScheduleList(): void {
  const st = state();
  st.gen = (st.gen ?? 0) + 1;
  st.rows = null; st.at = 0; st.inflight = null;
}

export async function readySchedules(): Promise<ScheduleRow[]> {
  return (await listSchedules()).filter((s) => s.status === "ready");
}

/** Card #612 S3b: the ready schedules read from the directory NOW (no cache, no earlier load joined),
 *  for every caller that decides what a restore or a write reaches. */
export async function freshReadySchedules(): Promise<ScheduleRow[]> {
  return (await listSchedules({ fresh: true })).filter((s) => s.status === "ready");
}

/** Card #719: is this schedule (or its company) deleted right now? A fresh read of the directory (never
 *  the cache): the write gate asks it AFTER a request has waited for the gate, so a request that waited
 *  while its schedule was deleted never runs. Under a test's schedule list, that list answers. */
export async function scheduleDeletedNow(id: string): Promise<boolean> {
  return (await scheduleGoneNow(id)) !== null;
}

/** Card #719 slice 2b: scheduleDeletedNow, telling "erased" (for good) from "deleted"; null: neither.
 *  An erased row counts whatever its deletedAt says (an older build may have cleared it). */
export async function scheduleGoneNow(id: string): Promise<"deleted" | "erased" | null> {
  return (await scheduleStateNow(id)).gone;
}

/** Card #613 slice 3c: scheduleGoneNow, and where the schedule's company went if it was switched to another server
 *  (null: not switched). One fresh read of the directory, for the write gate once it is held. */
export async function scheduleStateNow(id: string): Promise<{ gone: "deleted" | "erased" | null; moved: ScheduleRow["moved"] | null }> {
  const st = state();
  if (st.loader) {
    const row = (await st.loader()).find((s) => s.id === id);
    return { gone: row?.erased ? "erased" : row?.deleted ? "deleted" : null, moved: row?.moved ?? null };
  }
  const rows = await dirPrisma().$queryRawUnsafe<{ e: boolean; d: boolean; toName: string | null; toAddress: string | null; toCompanySlug: string | null }[]>(
    `SELECT (s."status" = 'erased' OR c."status" = 'erased') AS e, (s."deletedAt" IS NOT NULL OR c."deletedAt" IS NOT NULL) AS d,
            m."toName", m."toAddress", m."toCompanySlug"
       FROM yosched_dir."schedules" s JOIN yosched_dir."companies" c ON c."id" = s."companyId"
       LEFT JOIN yosched_dir."company_moves" m ON m."companyId" = c."id" AND m."movedAt" IS NOT NULL
      WHERE s."id" = $1`, id);
  const r = rows[0];
  return {
    gone: r?.e ? "erased" : r?.d ? "deleted" : null,
    moved: r?.toCompanySlug ? { toName: r.toName as string, toAddress: r.toAddress as string, toCompanySlug: r.toCompanySlug } : null,
  };
}

/** Card #719: true while a test's schedule list stands in for the directory (no database to ask). */
export function scheduleListStubbed(): boolean {
  return state().loader !== null;
}

/** One schedule by id; a miss rereads the directory once (a schedule made a moment ago). */
export async function getSchedule(id: string): Promise<ScheduleRow | null> {
  const hit = (await listSchedules()).find((s) => s.id === id);
  if (hit) return hit;
  return (await listSchedules({ fresh: true })).find((s) => s.id === id) ?? null;
}

/** The schedule a request address names ("<company slug>/<schedule slug>"), any status. */
export async function findScheduleBySlugs(companySlug: string, slug: string): Promise<ScheduleRow | null> {
  const pick = (rows: ScheduleRow[]) => rows.find((s) => s.companySlug === companySlug && s.slug === slug) ?? null;
  return pick(await listSchedules()) ?? pick(await listSchedules({ fresh: true }));
}

/** Tests only: replace the directory read (null = the real directory) and forget the cache. */
export function setScheduleLoaderForTests(loader: Loader | null): void {
  const st = state();
  st.loader = loader; st.rows = null; st.at = 0; st.inflight = null; st.gen = (st.gen ?? 0) + 1;
}
