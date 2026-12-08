import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compareSync, hashSync } from "bcryptjs";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #613 slice 4: the first Server Admin of a new server, on a REAL Postgres (a private embedded server, never
// the live database) built from the current schema (fresh-install-613s4.test.ts replays the real migration history).

let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const T = 60_000;
const savedDir = process.env.YOSCHED_BACKUP_DIR;
const HASH = hashSync("correct horse battery staple", 4);

/** Back to a fresh install's sign-ins (the guard that keeps a Server Admin able to sign in is a test-only bypass here). */
async function noLogins() {
  await q(`SET session_replication_role = replica`);
  try {
    await q(`DELETE FROM yosched_dir.logins`);
    await q(`UPDATE yosched_dir.server_settings SET "setupDoneAt" = NULL WHERE id = 'default'`);
  } finally {
    await q(`RESET session_replication_role`);
  }
}
async function errorOf(p: Promise<unknown>): Promise<Error | null> {
  try { await p; return null; } catch (e) { return e as Error; }
}

beforeAll(async () => {
  process.env.YOSCHED_BACKUP_DIR = mkdtempSync(path.join(tmpdir(), "ys-first-admin-613s4-"));
  pg = await startTestPg(["public"]);
}, T);
afterAll(async () => {
  await pg?.stop();
  if (savedDir === undefined) delete process.env.YOSCHED_BACKUP_DIR; else process.env.YOSCHED_BACKUP_DIR = savedDir;
});

describe("card #613 s4: the first Server Admin", () => {
  it("a fresh install has no login and an open first run", async () => {
    expect((await q(`SELECT count(*)::int AS n FROM yosched_dir.logins`)).rows[0].n).toBe(0);
    const { inFirstRun } = await import("@/lib/backup/service");
    expect(await inFirstRun(async () => "open")).toBe("open");
  }, T);

  it("refuses a bad email and writes nothing", async () => {
    const { createFirstServerAdmin } = await import("@/lib/directory/first-admin");
    for (const email of ["", "not-an-email", " user-1@example.com x"]) {
      expect(await errorOf(createFirstServerAdmin({ email, name: "Admin", passwordHash: HASH }))).toBeTruthy();
    }
    expect((await q(`SELECT count(*)::int AS n FROM yosched_dir.logins`)).rows[0].n).toBe(0);
  }, T);

  it("waits for a first-run restore that holds the lock, then refuses when it made a login (nothing written)", async () => {
    const { createFirstServerAdmin, FirstAdminRefused } = await import("@/lib/directory/first-admin");
    const { FIRST_RUN_LOCK_SQL } = await import("@/lib/directory/provision");
    const other = pg.newClient();
    await other.connect();
    await other.query("BEGIN");
    await other.query(FIRST_RUN_LOCK_SQL);
    let settled = false;
    const run2 = errorOf(createFirstServerAdmin({ email: "user-1@example.com", name: "Admin", passwordHash: HASH })).finally(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 300));
    expect(settled).toBe(false); // it waits for the restore's lock
    await other.query(`INSERT INTO yosched_dir.logins (id, email, name, "updatedAt") VALUES ('lrestored', 'user-2@example.com', 'Restored', now())`);
    await other.query("COMMIT");
    expect(await run2).toBeInstanceOf(FirstAdminRefused);
    expect((await q(`SELECT id FROM yosched_dir.logins ORDER BY id`)).rows.map((r) => r.id)).toEqual(["lrestored"]);
    await other.end();
    await noLogins();
  }, T);

  it("makes one Server Admin who must change the password, and closes the first run", async () => {
    const { createFirstServerAdmin } = await import("@/lib/directory/first-admin");
    const made = await createFirstServerAdmin({ email: "User-1@Example.com", name: "Admin", passwordHash: HASH });
    const rows = (await q(`SELECT * FROM yosched_dir.logins`)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: made.id, email: "User-1@Example.com", isServerAdmin: true, mustChangePassword: true });
    expect(compareSync("correct horse battery staple", rows[0].passwordHash)).toBe(true);
    expect((await q(`SELECT "setupDoneAt" IS NOT NULL AS done FROM yosched_dir.server_settings WHERE id = 'default'`)).rows[0].done).toBe(true);
    const { inFirstRun } = await import("@/lib/backup/service");
    expect(await inFirstRun(async () => "open")).toBeNull();
    const { loginMaySignIn } = await import("@/lib/directory/logins");
    expect(await loginMaySignIn(made.id)).toBe(true);
  }, T);

  it("refuses a second time, and two at once make one", async () => {
    const { createFirstServerAdmin, FirstAdminRefused } = await import("@/lib/directory/first-admin");
    expect(await errorOf(createFirstServerAdmin({ email: "user-3@example.com", name: "Admin", passwordHash: HASH }))).toBeInstanceOf(FirstAdminRefused);
    await noLogins();
    const both = await Promise.allSettled([
      createFirstServerAdmin({ email: "user-4@example.com", name: "Admin", passwordHash: HASH }),
      createFirstServerAdmin({ email: "user-5@example.com", name: "Admin", passwordHash: HASH }),
    ]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await q(`SELECT count(*)::int AS n FROM yosched_dir.logins`)).rows[0].n).toBe(1);
  }, T);
});
