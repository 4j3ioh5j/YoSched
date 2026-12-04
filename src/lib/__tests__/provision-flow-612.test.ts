import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";
import { defaultGroups } from "@/lib/default-groups";

// Card #612 S3b: a server administrator makes a new, empty schedule. On a REAL Postgres (a private
// embedded server; never the live database): the schema, the default groups at today's definitions,
// the creator's access, the ready flip's locks, and the cleanup of a failed run.

let pg: TestPg;
let company: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const sorted = (a: string[]) => [...a].sort();

beforeAll(async () => {
  pg = await startTestPg(["public"], ["public"], async (admin, schema) => {
    // Card #686: the first schedule has a user, so first-run setup is closed and new schedules may become ready.
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gfirst', 'Administrators', ARRAY['users:view'], 3, now())`);
    await admin.query(`INSERT INTO users (id, email, name, "passwordHash", "groupId", "isActive", "updatedAt") VALUES ('ufirst', 'user-9@example.com', 'First', 'hash-9', 'gfirst', true, now())`);
  });
  company = (await q(`SELECT "companyId" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].companyId;
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, now()),
    ('lother', 'user-2@example.com', 'Other', false, now())`);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

async function actor() {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = 'ladmin'`)).rows[0].sessionVersion as number;
  return { loginId: "ladmin", sv, ep: await getDirEpoch() };
}

describe("card #612 S3b: a new schedule", () => {
  it("is ready, with today's four default groups and the creator in Admin", async () => {
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const made = await provisionSchedule({ companyId: company, name: "Second", slug: "second", creator: { loginId: "ladmin", name: "Server Admin" } });
    expect(made.schemaName).toBe(`s_${made.id}`);
    const row = (await q(`SELECT status, slug, name FROM yosched_dir.schedules WHERE id = $1`, [made.id])).rows[0];
    expect(row).toEqual({ status: "ready", slug: "second", name: "Second" });
    const groups = (await q(`SELECT name, permissions, level, "isSystem", "permissionsLocked" FROM ${made.schemaName}.groups ORDER BY name`)).rows;
    expect(groups.map((g) => ({ ...g, permissions: sorted(g.permissions) }))).toEqual(
      defaultGroups().map((g) => ({ ...g, permissions: sorted(g.permissions) })).sort((a, b) => a.name.localeCompare(b.name)));
    const users = (await q(`SELECT u."loginId", u."isActive", u.name, g.name grp FROM ${made.schemaName}.users u JOIN ${made.schemaName}.groups g ON g.id = u."groupId"`)).rows;
    expect(users).toEqual([{ loginId: "ladmin", isActive: true, name: "Server Admin", grp: "Admin" }]);
  });

  it("refuses a slug the company already uses, leaving nothing behind", async () => {
    const { provisionSchedule, SlugTakenError } = await import("@/lib/directory/provision");
    const before = (await q(`SELECT count(*)::int n FROM pg_namespace WHERE nspname LIKE 's\\_%'`)).rows[0].n;
    await expect(provisionSchedule({ companyId: company, name: "Again", slug: "second", creator: { loginId: "ladmin", name: "A" } })).rejects.toBeInstanceOf(SlugTakenError);
    expect((await q(`SELECT count(*)::int n FROM pg_namespace WHERE nspname LIKE 's\\_%'`)).rows[0].n).toBe(before);
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.schedules WHERE status = 'provisioning'`)).rows[0].n).toBe(0);
  });

  it("a failed run leaves no row and no schema, and releases the provisioning lock", async () => {
    const { provisionSchedule, PROVISION_LOCK_SQL } = await import("@/lib/directory/provision");
    await expect(provisionSchedule({ companyId: company, name: "Broken", slug: "broken", creator: { loginId: "ladmin", name: "A" } },
      { beforeFlip: async () => { throw new Error("injected failure"); } })).rejects.toThrow(/injected failure/);
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.schedules WHERE slug = 'broken'`)).rows[0].n).toBe(0);
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.schedules s JOIN pg_namespace n ON n.nspname = s."schemaName" WHERE s.status <> 'ready'`)).rows[0].n).toBe(0);
    const c = pg.newClient(); await c.connect();
    try { expect((await c.query(`SELECT pg_try_advisory_lock(${PROVISION_LOCK_SQL}) ok`)).rows[0].ok).toBe(true); } finally { await c.end(); }
  });

  it("a login deleted before the flip leaves no link in the new schedule", async () => {
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const { deleteLogin } = await import("@/lib/directory/logins");
    const made = await provisionSchedule({ companyId: company, name: "Third", slug: "third", creator: { loginId: "ladmin", name: "A" } }, {
      beforeFlip: async (client) => {
        // As a copy would: a row linking a login that has no access anywhere else yet.
        await client.query(`INSERT INTO users (id, name, "groupId", "loginId", "isActive", "updatedAt") SELECT 'ucopy', 'Other', id, 'lother', true, now() FROM groups WHERE name = 'Staff'`);
        expect(await deleteLogin(await actor(), "lother")).toBe(true); // a provisioning schedule gives no access
      },
    });
    expect((await q(`SELECT "loginId", "isActive" FROM ${made.schemaName}.users WHERE id = 'ucopy'`)).rows[0]).toEqual({ loginId: null, isActive: false });
  });

  it("the flip waits for a directory write in progress (no deadlock), and the write never saw the schedule", async () => {
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const { dirWrite } = await import("@/lib/directory/dir-write");
    const signal = () => { let r!: () => void; const p = new Promise<void>((res) => { r = res; }); return { p, r }; };
    const atFlip = signal(), goFlip = signal(), inWrite = signal(), endWrite = signal();
    const made = provisionSchedule({ companyId: company, name: "Fourth", slug: "fourth", creator: { loginId: "ladmin", name: "A" } },
      { beforeFlip: async () => { atFlip.r(); await goFlip.p; } });
    await atFlip.p; // the schema is built; the flip is next
    const write = dirWrite({ logins: ["ladmin"] }, async (tx) => {
      inWrite.r();
      await endWrite.p;
      return (await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int n FROM yosched_dir.schedules WHERE slug = 'fourth' AND status = 'ready'`))[0].n;
    });
    await inWrite.p; // the write holds SHARE on the schedules table
    goFlip.r();
    await new Promise((r) => setTimeout(r, 300));
    expect((await q(`SELECT status FROM yosched_dir.schedules WHERE slug = 'fourth'`)).rows[0].status).toBe("provisioning"); // the flip waits
    endWrite.r();
    expect(await write).toBe(0);
    expect((await made).id).toBeTruthy();
    expect((await q(`SELECT status FROM yosched_dir.schedules WHERE slug = 'fourth'`)).rows[0].status).toBe("ready");
  }, 30_000);

  it("card #612 S3b r1: flip first: a directory write that starts during the flip waits, then sees the new schedule", async () => {
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const { deleteLogin, adminUpdateLogin } = await import("@/lib/directory/logins");
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES
      ('lflip', 'user-3@example.com', 'Flip', false, now()), ('lflip2', 'user-4@example.com', 'Flip Two', false, now())`);
    const waiting = async (like: string) => {
      for (let i = 0; i < 100; i++) {
        const n = (await q(`SELECT count(*)::int n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1`, [like])).rows[0].n;
        if (n > 0) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`nothing waited on ${like}`);
    };
    // Another session holds the copied login's row, so the flip stops at its key-share step: after it
    // has taken the schedules table (ROW EXCLUSIVE), before it commits.
    const hold = pg.newClient(); await hold.connect();
    try {
      const made = provisionSchedule({ companyId: company, name: "Fifth", slug: "fifth", creator: { loginId: "ladmin", name: "A" } }, {
        beforeFlip: async (client) => {
          await client.query(`INSERT INTO users (id, name, "groupId", "loginId", "isActive", "updatedAt") SELECT 'uflip', 'Flip', id, 'lflip', true, now() FROM groups WHERE name = 'Staff'`);
          await hold.query("BEGIN");
          await hold.query(`SELECT id FROM yosched_dir.logins WHERE id = 'lflip' FOR UPDATE`);
        },
      });
      await waiting("%FOR KEY SHARE%"); // the flip holds the table and waits
      const del = deleteLogin(await actor(), "lflip");
      const upd = adminUpdateLogin(await actor(), "lflip2", { email: "user-5@example.com" });
      await new Promise((r) => setTimeout(r, 300));
      expect((await q(`SELECT count(*)::int n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%IN SHARE MODE%'`)).rows[0].n).toBe(2); // both writes wait for the flip
      await hold.query("COMMIT");
      const s = (await made).schemaName;
      expect(await del).toBe(false); // the new schedule is ready by the time the write reads: the login keeps its access
      await upd; // no deadlock
      expect((await q(`SELECT count(*)::int n FROM yosched_dir.logins WHERE id = 'lflip'`)).rows[0].n).toBe(1);
      expect((await q(`SELECT "loginId", "isActive" FROM ${s}.users WHERE id = 'uflip'`)).rows[0]).toEqual({ loginId: "lflip", isActive: true });
      expect((await q(`SELECT email FROM yosched_dir.logins WHERE id = 'lflip2'`)).rows[0].email).toBe("user-5@example.com");
    } finally {
      await hold.query("ROLLBACK").catch(() => {});
      await hold.end();
    }
  }, 30_000);
});
