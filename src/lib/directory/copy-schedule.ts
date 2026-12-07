// Card #612 S3b: Copy schedule. The source is read as a backup reads it (its gate held exclusively, one
// consistent snapshot), and the new schedule is filled with the restore engine's replaceAll on the
// provisioning connection. restoreBackup is NOT used: it signs every linked login out everywhere.

import { prisma } from "@/lib/prisma";
import { encrypt, decrypt } from "@/lib/crypto";
import { writeGate } from "@/lib/write-gate";
import { runInScheduleId } from "@/lib/schedule-context";
import { snapshotPayload, asDbOf } from "@/lib/backup/service";
import { appliedMigrations, readCatalog, replaceAll, type Db, type SecretCodec } from "@/lib/backup/engine";
import { validatePayload, type BackupPayload } from "@/lib/backup/tables";
import { provisionSchedule } from "./provision";
import { SCHEDULE_MIGRATIONS } from "./schedule-migrations.generated";

/** The actor has no active access to the source whose group may back it up. */
export class CopyNotAllowedError extends Error {
  constructor() { super("You can copy a schedule only when you can back it up."); this.name = "CopyNotAllowedError"; }
}
/** The source isn't at this build's migrations (it is being updated). */
export class CopySourceVersionError extends Error {
  constructor() { super("That schedule is being updated. Try again in a few minutes."); this.name = "CopySourceVersionError"; }
}

const secrets: SecretCodec = { reveal: decrypt, protect: encrypt };

/** Card #612 S3b/S5a: everything in a schedule, read as a backup reads it (its gate held exclusively, one
 *  consistent snapshot), for Copy and for a schedule package. A server administrator has no data access of
 *  its own: this reads everything, so the actor needs what a backup of the schedule needs (an active row
 *  whose group has data:backup). The schedule must be at this build's migrations. */
export async function readSourceSnapshot(scheduleId: string, loginId: string): Promise<BackupPayload> {
  return runInScheduleId(scheduleId, async () => {
    const me = await prisma.user.findFirst({ where: { loginId, isActive: true }, select: { group: { select: { permissions: true } } } });
    if (!me?.group.permissions.includes("data:backup")) throw new CopyNotAllowedError();
    const applied = await prisma.$transaction((tx) => appliedMigrations(asDbOf(tx)));
    const want = SCHEDULE_MIGRATIONS.map((m) => m.name);
    if (applied.length !== want.length || applied.some((n, i) => n !== want[i])) throw new CopySourceVersionError();
    return writeGate.exclusive(() => snapshotPayload());
  });
}

export async function copySchedule(o: {
  sourceScheduleId: string; companyId: string; name: string; slug: string; withAccess: boolean; creator: { loginId: string; name: string };
}): Promise<{ id: string; schemaName: string }> {
  const payload = await readSourceSnapshot(o.sourceScheduleId, o.creator.loginId);

  return provisionSchedule({ companyId: o.companyId, name: o.name, slug: o.slug, creator: o.creator }, {
    keepGroups: true,
    beforeFlip: async (client) => {
      const db: Db = {
        query: async <T,>(sql: string, ...p: unknown[]) => (await client.query(sql, p)).rows as T[],
        exec: async (sql: string, ...p: unknown[]) => (await client.query(sql, p)).rowCount ?? 0,
      };
      await client.query("BEGIN");
      try {
        const catalog = await readCatalog(db);
        validatePayload(payload, catalog, await appliedMigrations(db));
        await replaceAll(db, catalog, payload, secrets, async () => {});
        // The copy never backs up with the source's key. Card #796 S5: its automatic backup is on and nobody's choice yet.
        await db.exec(`UPDATE "backup_settings" SET "autoEnabled" = true, "autoChosenAt" = NULL, "publicKey" = NULL, "keyId" = NULL, "keyCreatedAt" = NULL, "verifiedAt" = NULL,
          "pendingPublicKey" = NULL, "pendingKeyId" = NULL, "pendingKeyCreatedAt" = NULL, "updatedAt" = now()`);
        if (!o.withAccess) {
          // Nobody else signs in; their rows stay for history and staff links. The flip then gives the creator Admin.
          await db.exec(`UPDATE "users" SET "loginId" = NULL, "isActive" = false, "updatedAt" = now() WHERE "loginId" IS DISTINCT FROM $1`, o.creator.loginId);
        }
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      }
    },
  });
}
