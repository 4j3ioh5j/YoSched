import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { gateFor } from "@/lib/write-gate";
import { runInScheduleId, currentScheduleRef } from "@/lib/schedule-context";
import { assertUsersAdminSurvives, isConcurrentChangeFailure } from "@/lib/user-lifecycle";
import { assertSchemaName } from "./db-url";
import { SessionEndedError, type ActorClaims } from "./dir-write";
import { NotCompanyAdminError } from "./company-admin";
import { SCHEDULE_DELETED, ScheduleDeletedError } from "./deleted-errors";

// Card #612 S4: give or take away a login's access to one schedule (the manage-access page). A
// server administrator, or an administrator of the schedule's company. Access is the schedule's
// own users row whose loginId is the login: a grant reactivates it (in the chosen group) or adds
// one; a revoke makes it inactive (the row, its staff link and its history stay).
//
// The caller holds the directory gate shared (dirRoute); this takes the schedule's gate shared and
// runs ONE transaction in the schedule, in this order:
//   1. LOCK users IN SHARE ROW EXCLUSIVE MODE: it conflicts with every writer of users (ROW
//      EXCLUSIVE) and with itself, so two access changes, or an access change and a Users-page edit,
//      never both pass the last-administrator check on the same snapshot (Codex WARNING, PLAN r2);
//   2. the actor's logins row FOR SHARE: session version and epoch rechecked (401), then the
//      authority: server administrator, or the company_admins row FOR SHARE (403). A role removal
//      (dirWrite: users ROW EXCLUSIVE first, then logins) waits for us, or committed first and we
//      see no role;
//   3. a grant: the target login FOR KEY SHARE (deleted in between: 409);
//   4. the users-administrator check (the one the Users page uses), on this transaction (409);
//   5. the users row write, then the access_log row.

export class AccessError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = "AccessError"; }
}

/** Card #612 S5a: may this existing login be given access to a schedule by someone who manages its company?
 *  Manage access and Import (schedule-package.ts) both ask this one rule, so a condition added here holds on
 *  both paths. Today every existing login may: sign-in details are a server administrator's alone (owner
 *  decision #87), so access gives no power over the login itself. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function loginMayBeGranted(login: { id: string }): boolean {
  return true;
}

export type AccessChange = { scheduleId: string; action: "grant" | "revoke"; targetLoginId: string; groupId?: string };

export async function changeAccess(actor: ActorClaims, c: AccessChange): Promise<{ userId: string; groupName: string | null }> {
  // Card #719: a deleted schedule (runInScheduleId, or the recheck below) answers 410.
  return gateFor(c.scheduleId).shared(() => runInScheduleId(c.scheduleId, async () => {
    const ref = currentScheduleRef();
    if (!ref) throw new Error("no schedule");
    const schema = assertSchemaName(ref.schemaName);
    try {
      return await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`LOCK TABLE "${schema}"."users" IN SHARE ROW EXCLUSIVE MODE`);

        const me = (await tx.$queryRawUnsafe<{ sessionVersion: number; isServerAdmin: boolean }[]>(
          `SELECT "sessionVersion", "isServerAdmin" FROM yosched_dir."logins" WHERE "id" = $1 FOR SHARE`, actor.loginId))[0];
        const epoch = (await tx.$queryRawUnsafe<{ epoch: string }[]>(`SELECT "epoch" FROM yosched_dir."auth_state" WHERE "id" = 'default'`))[0]?.epoch;
        if (!me || me.sessionVersion !== actor.sv || !epoch || epoch !== actor.ep) throw new SessionEndedError();
        // Card #719: a delete holds this schedule's gate exclusive; read again here, under the gate and the lock.
        const gone = (await tx.$queryRawUnsafe<{ d: boolean }[]>(
          `SELECT (s."deletedAt" IS NOT NULL OR c."deletedAt" IS NOT NULL) AS d FROM yosched_dir."schedules" s
             JOIN yosched_dir."companies" c ON c."id" = s."companyId" WHERE s."id" = $1`, c.scheduleId))[0]?.d;
        if (gone !== false) throw new AccessError(SCHEDULE_DELETED, 410);
        if (!me.isServerAdmin) {
          const role = await tx.$queryRawUnsafe<unknown[]>(
            `SELECT 1 FROM yosched_dir."company_admins" ca JOIN yosched_dir."companies" c ON c."id" = ca."companyId"
               JOIN yosched_dir."schedules" s ON s."companyId" = c."id"
              WHERE s."id" = $1 AND ca."loginId" = $2 AND c."status" = 'active' FOR SHARE OF ca`, c.scheduleId, actor.loginId);
          if (!role.length) throw new NotCompanyAdminError();
        }

        const row = await tx.user.findFirst({ where: { loginId: c.targetLoginId }, select: { id: true, isActive: true, groupId: true } });
        if (c.action === "revoke") {
          if (!row || !row.isActive) throw new AccessError("That login has no access to this schedule.", 404);
          await assertUsersAdminSurvives({ kind: "updateUser", userId: row.id, isActive: false }, tx);
          await tx.user.update({ where: { id: row.id }, data: { isActive: false } });
          await log(tx, actor.loginId, c, null);
          return { userId: row.id, groupName: null };
        }

        const target = (await tx.$queryRawUnsafe<{ id: string; name: string }[]>(
          `SELECT "id", "name" FROM yosched_dir."logins" WHERE "id" = $1 FOR KEY SHARE`, c.targetLoginId))[0];
        if (!target) throw new AccessError("That login no longer exists.", 409);
        if (!loginMayBeGranted(target)) throw new AccessError("That login can't be given access to this schedule.", 403);
        const group = c.groupId ? await tx.group.findUnique({ where: { id: c.groupId }, select: { id: true, name: true } }) : null;
        if (!group) throw new AccessError("Choose a group.", 400);
        let userId: string;
        if (row) {
          await assertUsersAdminSurvives({ kind: "updateUser", userId: row.id, isActive: true, groupId: group.id }, tx);
          await tx.user.update({ where: { id: row.id }, data: { isActive: true, groupId: group.id } });
          userId = row.id;
        } else {
          userId = (await tx.user.create({ data: { name: target.name, groupId: group.id, loginId: target.id, isActive: true }, select: { id: true } })).id;
        }
        await log(tx, actor.loginId, c, group.name);
        return { userId, groupName: group.name };
      }, { timeout: 15_000, maxWait: 15_000 });
    } catch (e) {
      if (isConcurrentChangeFailure(e)) {
        throw new AccessError("Someone else changed this at the same moment. Try again.", 409);
      }
      throw e;
    }
  })).catch((e) => {
    if (e instanceof ScheduleDeletedError) throw new AccessError(e.message, 410);
    throw e;
  });
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

async function log(tx: Tx, actorLoginId: string, c: AccessChange, groupName: string | null): Promise<void> {
  await tx.$executeRawUnsafe(
    `INSERT INTO yosched_dir."access_log" ("id", "actorLoginId", "scheduleId", "targetLoginId", "action", "groupName") VALUES ($1, $2, $3, $4, $5, $6)`,
    randomUUID(), actorLoginId, c.scheduleId, c.targetLoginId, c.action, groupName);
}

/** The record of a login made on the manage-access page (a server administrator). */
export async function logLoginCreated(actorLoginId: string, scheduleId: string, targetLoginId: string): Promise<void> {
  const { dirPrisma } = await import("./client");
  await dirPrisma().accessLog.create({ data: { actorLoginId, scheduleId, targetLoginId, action: "create-login" } });
}
