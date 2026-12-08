import { CAN_MANAGE_COMPANY_SQL, CompanyInputError, CompanySlugTakenError, NotCompanyAdminError, checkCompanyInput } from "./company-admin";
import { isUniqueViolation } from "./db-errors";
import { assertCompanyNotMoving, viaClient, viaTx } from "./company-moves";
import { dirWrite, SessionEndedError, type ActorClaims } from "./dir-write";
import { provisioningClient, SlugTakenError } from "./provision";
import { forgetScheduleList } from "./schedules";
import { checkScheduleInput } from "./schedule-input";
import { CompanyDeletedError, ScheduleDeletedError } from "./deleted-errors";

// Card #683: renaming a schedule or a company, with an optional new address (slug). The database
// keeps every address it ever had (company_addresses, schedule_addresses, kept by triggers): the old
// one stays reserved for it and forwards to the new one; only it can take it back.

/** The schedule isn't ready (still being made, or failed): it can't be renamed now. */
export class ScheduleNotReadyError extends Error {
  constructor() { super("This schedule isn't ready yet. Try again in a minute."); this.name = "ScheduleNotReadyError"; }
}


/** A server administrator, or an administrator of the schedule's company, renames a ready schedule.
 *  The lock order is the ready flip's: the schedules table (ROW EXCLUSIVE), the row, the schedule
 *  addresses, then the actor's login (KEY SHARE) with the session recheck; then the write. */
export async function renameSchedule(actor: ActorClaims, input: { scheduleId: string; name: unknown; slug: unknown }): Promise<{ name: string; slug: string }> {
  const checked = checkScheduleInput({ name: input.name, slug: input.slug });
  if ("error" in checked) throw new CompanyInputError(checked.error);
  const client = await provisioningClient();
  try {
    await client.query(`SET lock_timeout = '15s'; SET statement_timeout = '30s'`);
    await client.query("BEGIN");
    try {
      await client.query(`LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE`);
      const row = (await client.query<{ companyId: string; status: string; slug: string; name: string; deletedAt: Date | null }>(
        `SELECT "companyId", "status", "slug", "name", "deletedAt" FROM yosched_dir."schedules" WHERE "id" = $1 FOR UPDATE`, [input.scheduleId])).rows[0];
      if (!row) throw new CompanyInputError("Choose a schedule.");
      await client.query(`LOCK TABLE yosched_dir."schedule_addresses" IN ROW EXCLUSIVE MODE`);
      await assertCompanyNotMoving(viaClient(client), row.companyId); // card #613 3a: before the login
      const me = (await client.query<{ sessionVersion: number }>(
        `SELECT "sessionVersion" FROM yosched_dir."logins" WHERE "id" = $1 FOR KEY SHARE`, [actor.loginId])).rows[0];
      const epoch = (await client.query<{ epoch: string }>(`SELECT "epoch" FROM yosched_dir."auth_state" WHERE "id" = 'default'`)).rows[0]?.epoch;
      if (!me || me.sessionVersion !== actor.sv || !epoch || epoch !== actor.ep) throw new SessionEndedError();
      const may = await client.query(`${CAN_MANAGE_COMPANY_SQL} FOR KEY SHARE OF l`, [actor.loginId, row.companyId]);
      if (row.deletedAt) throw new ScheduleDeletedError(); // card #719: restore it first
      if (!may.rowCount) {
        // Card #719: a deleted company is managed by nobody (CAN_MANAGE_COMPANY_SQL): say it is deleted.
        const gone = (await client.query<{ d: boolean }>(`SELECT "deletedAt" IS NOT NULL AS d FROM yosched_dir."companies" WHERE "id" = $1`, [row.companyId])).rows[0]?.d;
        if (gone) throw new ScheduleDeletedError();
        throw new NotCompanyAdminError();
      }
      if (row.status !== "ready") throw new ScheduleNotReadyError();
      if (row.name !== checked.name || row.slug !== checked.slug) {
        try {
          await client.query(`UPDATE yosched_dir."schedules" SET "name" = $2, "slug" = $3, "updatedAt" = now() WHERE "id" = $1`,
            [input.scheduleId, checked.name, checked.slug]);
        } catch (e) {
          if (isUniqueViolation(e)) throw new SlugTakenError();
          throw e;
        }
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    }
  } finally {
    await client.end().catch(() => {});
  }
  forgetScheduleList();
  return { name: checked.name, slug: checked.slug };
}

/** A server administrator renames a company (its schedules' addresses change with it). One
 *  directory write: the company lock steps, then the actor's session recheck, then the update. */
export async function renameCompany(actor: ActorClaims, input: { companyId: string; name: unknown; slug: unknown }): Promise<{ name: string; slug: string }> {
  const checked = checkCompanyInput({ name: input.name, slug: input.slug });
  if ("error" in checked) throw new CompanyInputError(checked.error);
  try {
    await dirWrite({ actor, requireServerAdmin: true, logins: [], companies: [input.companyId], moves: "guard" }, async (tx) => {
      await assertCompanyNotMoving(viaTx(tx), input.companyId); // card #613 3a
      const c = await tx.company.findUnique({ where: { id: input.companyId }, select: { status: true, name: true, slug: true, deletedAt: true } });
      if (!c || c.status !== "active") throw new CompanyInputError("Choose a company.");
      if (c.deletedAt) throw new CompanyDeletedError(); // card #719: restore it first
      if (c.name === checked.name && c.slug === checked.slug) return;
      await tx.$executeRawUnsafe(`UPDATE yosched_dir."companies" SET "name" = $2, "slug" = $3, "updatedAt" = now() WHERE "id" = $1`,
        input.companyId, checked.name, checked.slug);
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new CompanySlugTakenError();
    throw e;
  } finally {
    forgetScheduleList();
  }
  return { name: checked.name, slug: checked.slug };
}
