import { dirPrisma } from "./client";
import { SCHEMA_NAME_RE } from "./db-url";

// Card #612: the list of schedules on this server, read from the directory and kept for a few
// seconds (every database call resolves its schedule, so the list must be cheap to consult).

export type ScheduleStatus = "provisioning" | "ready" | "failed" | "archived";
export type ScheduleRow = { id: string; companyId: string; companySlug: string; slug: string; name: string; schemaName: string; status: ScheduleStatus };

export const SCHEDULE_LIST_TTL_MS = 5_000;

type Loader = () => Promise<ScheduleRow[]>;
type CacheState = { rows: ScheduleRow[] | null; at: number; inflight: Promise<ScheduleRow[]> | null; loader: Loader | null };
const KEY = Symbol.for("yosched.scheduleDirectory");
function state(): CacheState {
  const g = globalThis as unknown as Record<symbol, CacheState | undefined>;
  return (g[KEY] ??= { rows: null, at: 0, inflight: null, loader: null });
}

async function loadFromDirectory(): Promise<ScheduleRow[]> {
  const rows = await dirPrisma().schedule.findMany({
    select: { id: true, companyId: true, slug: true, name: true, schemaName: true, status: true, company: { select: { slug: true } } },
    orderBy: { createdAt: "asc" },
  });
  // A row whose schema name breaks the rule is never used (it would reach SQL unquoted).
  return rows
    .filter((r) => SCHEMA_NAME_RE.test(r.schemaName) && r.schemaName !== "yosched_dir")
    .map(({ company, ...r }) => ({ ...r, companySlug: company.slug })) as ScheduleRow[];
}

/** Every schedule on this server, any status. */
export async function listSchedules(opts: { fresh?: boolean } = {}): Promise<ScheduleRow[]> {
  const st = state();
  if (!opts.fresh && st.rows && Date.now() - st.at < SCHEDULE_LIST_TTL_MS) return st.rows;
  if (st.inflight) return st.inflight;
  const load = st.loader ?? loadFromDirectory;
  const p = load().then(
    (rows) => { st.rows = rows; st.at = Date.now(); return rows; },
  ).finally(() => { st.inflight = null; });
  st.inflight = p;
  return p;
}

export async function readySchedules(): Promise<ScheduleRow[]> {
  return (await listSchedules()).filter((s) => s.status === "ready");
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
  st.loader = loader; st.rows = null; st.at = 0; st.inflight = null;
}
