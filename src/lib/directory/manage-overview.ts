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
export type ManageOverview = { companies: ManagedCompany[]; admins: CompanyAdminRow[]; schedules: ManagedSchedule[]; rebuilding: RebuildingSchedule[] };

export async function manageOverview(loginId: string, opts: { serverAdmin?: boolean } = {}): Promise<ManageOverview> {
  const companies = await managedCompanies(loginId);
  const ids = companies.map((c) => c.id);
  // Card #686: only a server administrator sees (and may finish or remove) an unfinished rebuild.
  const rebuilding = opts.serverAdmin ? await dirPrisma().$queryRawUnsafe<RebuildingSchedule[]>(
    `SELECT s."id", s."companyId", c."name" AS "companyName", s."slug", s."name"
       FROM yosched_dir."schedules" s JOIN yosched_dir."companies" c ON c."id" = s."companyId"
      WHERE s."status" = 'rebuilding' ORDER BY c."name", s."name", s."id"`) : [];
  if (!ids.length) return { companies, admins: [], schedules: [], rebuilding };
  const admins = await listCompanyAdmins(ids);
  const rows = await dirPrisma().$queryRawUnsafe<{ id: string; companyId: string; slug: string; name: string; schemaName: string }[]>(
    `SELECT "id", "companyId", "slug", "name", "schemaName" FROM yosched_dir."schedules"
      WHERE "status" = 'ready' AND "companyId" = ANY($1::text[]) AND to_regclass(format('%I."users"', "schemaName")) IS NOT NULL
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
  return { companies, admins, schedules, rebuilding };
}
