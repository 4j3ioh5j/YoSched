import { dirPrisma } from "./client";
import { movedScheduleHref } from "../other-server-href";

// Card #683: where an old address leads now. Every address a company or a schedule ever had stays
// in company_addresses / schedule_addresses (kept by triggers), owned by it for good. Only PAGES
// forward (one hop: the old address names the owner's id, and the owner's live address is read);
// API calls never resolve an old address (they get 404 and the page reloads), so a request can
// never land in a schedule it wasn't sent to.

/** The current "<company>/<schedule>" of the ready schedule this address belongs to (live or
 *  retired), or null when it names none (card #719: or the schedule or its company is deleted). A live
 *  address returns itself. */
export async function currentAddress(company: string, schedule: string): Promise<string | null> {
  if (!company || !schedule) return null;
  const rows = await dirPrisma().$queryRawUnsafe<{ co: string; sl: string }[]>(
    `SELECT c."slug" AS co, s."slug" AS sl
       FROM yosched_dir."company_addresses" ca
       JOIN yosched_dir."schedule_addresses" sa ON sa."companyId" = ca."companyId" AND sa."slug" = $2
       JOIN yosched_dir."schedules" s ON s."id" = sa."scheduleId" AND s."status" = 'ready' AND s."deletedAt" IS NULL
       JOIN yosched_dir."companies" c ON c."id" = s."companyId" AND c."status" = 'active' AND c."deletedAt" IS NULL
      WHERE ca."slug" = $1
      LIMIT 1`, company, schedule);
  return rows[0] ? `${rows[0].co}/${rows[0].sl}` : null;
}

/** Card #719: does this address (live or retired) belong to a deleted schedule, or to a schedule of a
 *  deleted company? Asked only where it would otherwise be "not found", so a page or a call there says
 *  "This schedule was deleted" instead. Card #719 slice 2b: "erased" when that schedule (or its company)
 *  was erased for good (whatever its deletedAt says); null when the address names no such schedule. */
export async function deletedAddress(company: string, schedule: string): Promise<"deleted" | "erased" | null> {
  if (!company || !schedule) return null;
  const rows = await dirPrisma().$queryRawUnsafe<{ erased: boolean }[]>(
    `SELECT (s."status" = 'erased' OR c."status" = 'erased') AS erased
       FROM yosched_dir."company_addresses" ca
       JOIN yosched_dir."schedule_addresses" sa ON sa."companyId" = ca."companyId" AND sa."slug" = $2
       JOIN yosched_dir."schedules" s ON s."id" = sa."scheduleId"
       JOIN yosched_dir."companies" c ON c."id" = s."companyId"
      WHERE ca."slug" = $1 AND (s."deletedAt" IS NOT NULL OR c."deletedAt" IS NOT NULL OR s."status" = 'erased' OR c."status" = 'erased')
      LIMIT 1`, company, schedule);
  return rows.length ? (rows[0].erased ? "erased" : "deleted") : null;
}

/** The page address an old one forwards to: the current address plus the rest of the path (and
 *  its query), or null when there is nowhere to go (unknown, or already current). */
export async function forwardTarget(company: string, schedule: string, rest: string): Promise<string | null> {
  const now = await currentAddress(company, schedule);
  if (!now || now === `${company}/${schedule}`) return null;
  const tail = rest.startsWith("/") ? rest : "/";
  return `/${now}${tail === "/" ? "" : tail}`;
}

/** Card #733: the company that holds or held this address (every address a company ever had stays
 *  its own), or null. Only the Admin pages ask, and they show the company only to a login that
 *  manages it. */
export async function companyIdByAddress(slug: string): Promise<string | null> {
  const rows = await dirPrisma().$queryRawUnsafe<{ id: string }[]>(
    `SELECT "companyId" AS id FROM yosched_dir."company_addresses" WHERE "slug" = $1 LIMIT 1`, slug);
  return rows[0]?.id ?? null;
}

/** Card #733: the schedule of this company that holds or held this address, or null. */
export async function scheduleIdByAddress(companyId: string, slug: string): Promise<string | null> {
  const rows = await dirPrisma().$queryRawUnsafe<{ id: string }[]>(
    `SELECT "scheduleId" AS id FROM yosched_dir."schedule_addresses" WHERE "companyId" = $1 AND "slug" = $2 LIMIT 1`, companyId, slug);
  return rows[0]?.id ?? null;
}

/** Card #613 slice 3c: where a page of a switched company now is, on its new server: the address (live or retired)
 *  names a schedule of this server whose company was switched; the target keeps the schedule's live slug here and
 *  the rest of the path. Null when the address names no such schedule. */
export async function movedForwardTarget(company: string, schedule: string, rest: string): Promise<string | null> {
  if (!company || !schedule) return null;
  const rows = await dirPrisma().$queryRawUnsafe<{ toAddress: string; toCompanySlug: string; sl: string }[]>(
    `SELECT m."toAddress", m."toCompanySlug", s."slug" AS sl
       FROM yosched_dir."company_addresses" ca
       JOIN yosched_dir."schedule_addresses" sa ON sa."companyId" = ca."companyId" AND sa."slug" = $2
       JOIN yosched_dir."schedules" s ON s."id" = sa."scheduleId" AND s."status" = 'ready' AND s."deletedAt" IS NULL
       JOIN yosched_dir."companies" c ON c."id" = s."companyId" AND c."status" = 'active' AND c."deletedAt" IS NULL
       JOIN yosched_dir."company_moves" m ON m."companyId" = c."id" AND m."movedAt" IS NOT NULL AND m."toCompanySlug" IS NOT NULL
      WHERE ca."slug" = $1
      LIMIT 1`, company, schedule);
  return rows[0] ? movedScheduleHref(rows[0].toAddress, rows[0].toCompanySlug, rows[0].sl, rest) : null;
}
