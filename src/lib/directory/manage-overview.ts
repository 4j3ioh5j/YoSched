import { dirPrisma } from "./client";
import { assertSchemaName } from "./db-url";
import { managedCompanies, listCompanyAdmins, type ManagedCompany, type CompanyAdminRow } from "./company-admin";

// Card #612 S4: what the manage-access page shows a server or company administrator: the companies
// they manage, each one's administrators, and per ready schedule of those companies, the rows that
// have a login (email, name, group, active) and the schedule's groups. Read-only.

export type AccessRow = { userId: string; loginId: string; email: string | null; name: string; groupName: string; isActive: boolean };
export type ManagedSchedule = { id: string; companyId: string; slug: string; name: string; groups: { id: string; name: string }[]; access: AccessRow[] };
/** Card #686: a schedule a rebuild from a logins backup left unfinished (server administrators Resume or Discard it). */
export type RebuildingSchedule = { id: string; companyId: string; companyName: string; slug: string; name: string };
/** Card #719: one row of the Deleted list (server administrators). A deleted company is one row; a
 *  deleted schedule whose company is not deleted is a row of its own; schedules deleted along with
 *  their company are not listed apart (the company's restore brings them back). deletedAt is ISO. */
export type DeletedItem = { kind: "company" | "schedule"; id: string; companyId: string; companyName: string; name: string; slug: string; deletedAt: string; withCompany: boolean;
  /** A company: the names of the schedules deleted with it (its Restore brings them back). A schedule: []. */
  schedules: string[];
  /** Card #727: a company: every schedule of it that is not erased (also one deleted earlier on its own),
   *  whose saved backup files a server administrator can download. A schedule: [] (its own id is used). */
  backupSchedules: { id: string; name: string }[] };
/** Card #727: one row of the Erased list (server administrators): an erased schedule, whose saved backup
 *  files stay on the server. erasedAt is ISO. */
export type ErasedItem = { id: string; name: string; companyName: string; erasedAt: string };
/** Card #719: deleted: the Deleted list (server administrators only; empty otherwise). firstScheduleId /
 *  firstCompanyId: the server's first schedule (schema public) and its company, which can't be deleted.
 *  companies, schedules and admins never include a deleted company or schedule. */
export type ManageOverview = {
  companies: ManagedCompany[]; admins: CompanyAdminRow[]; schedules: ManagedSchedule[]; rebuilding: RebuildingSchedule[];
  deleted: DeletedItem[]; erased: ErasedItem[]; firstScheduleId: string | null; firstCompanyId: string | null;
};

/** Card #719: the Deleted list, newest first. */
async function deletedItems(): Promise<DeletedItem[]> {
  const rows = await dirPrisma().$queryRawUnsafe<(Omit<DeletedItem, "deletedAt"> & { deletedAt: Date | string })[]>(
    `SELECT 'company' AS "kind", c."id", c."id" AS "companyId", c."name" AS "companyName", c."name", c."slug", c."deletedAt", false AS "withCompany",
            ARRAY(SELECT s."name" FROM yosched_dir."schedules" s WHERE s."companyId" = c."id" AND s."deletedWithCompany" AND s."status" = 'ready'
                   ORDER BY s."name", s."id") AS "schedules",
            (SELECT COALESCE(json_agg(json_build_object('id', s."id", 'name', s."name") ORDER BY s."name", s."id"), '[]'::json)
               FROM yosched_dir."schedules" s WHERE s."companyId" = c."id" AND s."status" = 'ready') AS "backupSchedules"
       FROM yosched_dir."companies" c WHERE c."deletedAt" IS NOT NULL AND c."status" = 'active'
     UNION ALL
     SELECT 'schedule', s."id", s."companyId", c."name", s."name", s."slug", s."deletedAt", s."deletedWithCompany", ARRAY[]::text[], '[]'::json
       FROM yosched_dir."schedules" s JOIN yosched_dir."companies" c ON c."id" = s."companyId"
      WHERE s."deletedAt" IS NOT NULL AND c."deletedAt" IS NULL AND s."status" = 'ready'
     ORDER BY "deletedAt" DESC, "kind", "name", "id"`);
  return rows.map((r) => ({ ...r, deletedAt: r.deletedAt instanceof Date ? r.deletedAt.toISOString() : new Date(r.deletedAt).toISOString() }));
}

/** Card #727: the Erased list, newest first. */
async function erasedItems(): Promise<ErasedItem[]> {
  const rows = await dirPrisma().$queryRawUnsafe<(Omit<ErasedItem, "erasedAt"> & { erasedAt: Date | string | null })[]>(
    `SELECT s."id", s."name", c."name" AS "companyName", s."erasedAt"
       FROM yosched_dir."schedules" s JOIN yosched_dir."companies" c ON c."id" = s."companyId"
      WHERE s."status" = 'erased'
      ORDER BY s."erasedAt" DESC NULLS LAST, s."name", s."id"`);
  return rows.map((r) => ({ ...r, erasedAt: r.erasedAt === null ? "" : (r.erasedAt instanceof Date ? r.erasedAt : new Date(r.erasedAt)).toISOString() }));
}

export async function manageOverview(loginId: string, opts: { serverAdmin?: boolean } = {}): Promise<ManageOverview> {
  const companies = await managedCompanies(loginId); // card #719: never a deleted company
  const ids = companies.map((c) => c.id);
  // Card #686: only a server administrator sees (and may finish or remove) an unfinished rebuild.
  // Card #719: a rebuilding schedule is listed even when it comes back deleted (it must still be finished or discarded).
  const rebuilding = opts.serverAdmin ? await dirPrisma().$queryRawUnsafe<RebuildingSchedule[]>(
    `SELECT s."id", s."companyId", c."name" AS "companyName", s."slug", s."name"
       FROM yosched_dir."schedules" s JOIN yosched_dir."companies" c ON c."id" = s."companyId"
      WHERE s."status" = 'rebuilding' ORDER BY c."name", s."name", s."id"`) : [];
  const deleted = opts.serverAdmin ? await deletedItems() : [];
  const erased = opts.serverAdmin ? await erasedItems() : [];
  const first = (await dirPrisma().$queryRawUnsafe<{ id: string; companyId: string }[]>(
    `SELECT "id", "companyId" FROM yosched_dir."schedules" WHERE "schemaName" = 'public'`))[0];
  const base = { rebuilding, deleted, erased, firstScheduleId: first?.id ?? null, firstCompanyId: first?.companyId ?? null };
  if (!ids.length) return { companies, admins: [], schedules: [], ...base };
  const admins = await listCompanyAdmins(ids);
  const rows = await dirPrisma().$queryRawUnsafe<{ id: string; companyId: string; slug: string; name: string; schemaName: string }[]>(
    `SELECT "id", "companyId", "slug", "name", "schemaName" FROM yosched_dir."schedules"
      WHERE "status" = 'ready' AND "deletedAt" IS NULL AND "companyId" = ANY($1::text[]) AND to_regclass(format('%I."users"', "schemaName")) IS NOT NULL
      ORDER BY "name", "slug"`, ids);
  const schedules: ManagedSchedule[] = [];
  for (const s of rows) {
    const schema = assertSchemaName(s.schemaName);
    if (schema === "yosched_dir") continue;
    const groups = await dirPrisma().$queryRawUnsafe<{ id: string; name: string }[]>(`SELECT "id", "name" FROM "${schema}"."groups" ORDER BY "level" DESC, "name"`);
    const access = await dirPrisma().$queryRawUnsafe<AccessRow[]>(
      `SELECT u."id" AS "userId", u."loginId", l."email", l."name", g."name" AS "groupName", u."isActive"
         FROM "${schema}"."users" u JOIN yosched_dir."logins" l ON l."id" = u."loginId" JOIN "${schema}"."groups" g ON g."id" = u."groupId"
        ORDER BY u."isActive" DESC, l."name", l."email"`);
    schedules.push({ id: s.id, companyId: s.companyId, slug: s.slug, name: s.name, groups, access });
  }
  return { companies, admins, schedules, ...base };
}
