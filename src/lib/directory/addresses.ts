import { dirPrisma } from "./client";

// Card #683: where an old address leads now. Every address a company or a schedule ever had stays
// in company_addresses / schedule_addresses (kept by triggers), owned by it for good. Only PAGES
// forward (one hop: the old address names the owner's id, and the owner's live address is read);
// API calls never resolve an old address (they get 404 and the page reloads), so a request can
// never land in a schedule it wasn't sent to.

/** The current "<company>/<schedule>" of the ready schedule this address belongs to (live or
 *  retired), or null when it names none. A live address returns itself. */
export async function currentAddress(company: string, schedule: string): Promise<string | null> {
  if (!company || !schedule) return null;
  const rows = await dirPrisma().$queryRawUnsafe<{ co: string; sl: string }[]>(
    `SELECT c."slug" AS co, s."slug" AS sl
       FROM yosched_dir."company_addresses" ca
       JOIN yosched_dir."schedule_addresses" sa ON sa."companyId" = ca."companyId" AND sa."slug" = $2
       JOIN yosched_dir."schedules" s ON s."id" = sa."scheduleId" AND s."status" = 'ready'
       JOIN yosched_dir."companies" c ON c."id" = s."companyId" AND c."status" = 'active'
      WHERE ca."slug" = $1
      LIMIT 1`, company, schedule);
  return rows[0] ? `${rows[0].co}/${rows[0].sl}` : null;
}

/** The page address an old one forwards to: the current address plus the rest of the path (and
 *  its query), or null when there is nowhere to go (unknown, or already current). */
export async function forwardTarget(company: string, schedule: string, rest: string): Promise<string | null> {
  const now = await currentAddress(company, schedule);
  if (!now || now === `${company}/${schedule}`) return null;
  const tail = rest.startsWith("/") ? rest : "/";
  return `/${now}${tail === "/" ? "" : tail}`;
}
