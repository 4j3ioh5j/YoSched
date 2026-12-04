import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #612 S3b: a directory write decides which schedules it reaches INSIDE its transaction, after a
// SHARE lock on the schedules table, from a fresh read (never the few-second cache). So a schedule made
// ready a moment ago is reached, and the ready flip (ROW EXCLUSIVE on that table) can't interleave.

const SB = "cschedb00000000000000000a";
let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);

beforeAll(async () => {
  pg = await startTestPg(["public", "s_b"]);
  await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt")
    SELECT $1, "companyId", 'b', 'B', 's_b', 'provisioning', now() FROM yosched_dir.schedules WHERE "schemaName" = 'public'`, [SB]);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

describe("card #612 S3b: a directory write reads the ready schedules fresh, under a lock", () => {
  it("reaches a schedule made ready after the cache was filled, holding SHARE on the schedules table", async () => {
    const { readySchedules } = await import("@/lib/directory/schedules");
    const { dirWrite } = await import("@/lib/directory/dir-write");
    expect((await readySchedules()).map((s) => s.schemaName)).toEqual(["public"]); // the cache now holds the old list
    await q(`UPDATE yosched_dir.schedules SET status = 'ready' WHERE id = $1`, [SB]);
    const locks = await dirWrite({ logins: ["nobody"] }, async (tx) =>
      (await tx.$queryRawUnsafe<{ rel: string; mode: string }[]>(
        `SELECT n.nspname || '.' || c.relname rel, l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE l.pid = pg_backend_pid() AND l.locktype = 'relation'`)));
    expect(locks).toContainEqual({ rel: "yosched_dir.schedules", mode: "ShareLock" });
    expect(locks.some((l) => l.rel === "s_b.users" && l.mode === "RowExclusiveLock")).toBe(true);
  });
});
