import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #719 slice 2a (lesson: a new flag must be walked through fresh-server recovery in its real
// order): logins backup → first schedule backup → sign in → rebuild the others. The worst case: the
// logins file says the first schedule and its company are deleted (they never can be), and the only
// other server administrator's access lived in a schedule that is deleted with its company. Through the
// app's real Prisma clients (restoreFirstRun, restoreBackup "initial", rebuild). Real Postgres; never live.

let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const MAIN = "smain0000000000000000000";
const MAIN_CO = "cmain0000000000000000000";
const GONE = "cgone000000000000000000g";
const X = "sx00000000000000000000xx";
const PASS = "a long enough passphrase";

beforeAll(async () => {
  pg = await startTestPg(["public"], ["public"], async (admin, schema) => {
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Administrators', ARRAY['users:view','users:edit'], 3, now())`);
    await admin.query(`INSERT INTO users (id, name, "groupId", "isActive", "loginId", "updatedAt") VALUES ('ufirst', 'First', 'gadmin', true, 'ladmin', now())`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES ('ladmin', 'user-1@example.com', 'Server Admin', 'hash-1', true, now())`);
  const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
  setScheduleLoaderForTests(null);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll().catch(() => {});
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

describe("card #719: fresh-server recovery with deleted flags in the logins backup", () => {
  it("logins backup (first schedule flagged deleted, the other admin's schedule deleted) → first schedule → sign in → rebuild", async () => {
    const svc = await import("@/lib/backup/service");
    const { runInSchedule } = await import("@/lib/schedule-context");
    const { encodeBackup } = await import("@/lib/backup/format");
    const { forgetScheduleList, findScheduleBySlugs } = await import("@/lib/directory/schedules");
    const first = { id: MAIN, schemaName: "public" };

    // The old server's two backups.
    const schedulePayload = await runInSchedule(first, () => svc.snapshotPayload());
    const logins = structuredClone(await svc.directoryPayload());
    expect(logins.format).toBe(11); // card #796 (card #613 slice 2: 10 adds the other servers): 9 adds the company backup part; card #753: 8 adds the server part; card #719 2b: 7 adds the tombstones
    const d = logins.directory!;
    d.schedules.find((s) => s.id === MAIN)!.deletedAt = "2026-12-01T00:00:00.000Z";
    d.companies.find((c) => c.id === MAIN_CO)!.deletedAt = "2026-12-01T00:00:00.000Z";
    d.companies.push({ id: GONE, slug: "gone", name: "Gone", deletedAt: "2026-12-02T00:00:00.000Z" });
    d.companyAddresses.push({ slug: "gone", companyId: GONE, live: true });
    d.schedules.push({ id: X, companyId: GONE, slug: "x", name: "X", schemaName: `s_${X}`, deletedAt: "2026-12-02T00:00:00.000Z", deletedWithCompany: true });
    d.scheduleAddresses.push({ companyId: GONE, slug: "x", scheduleId: X, live: true });
    const second = { ...logins.tables.logins.find((l) => l.id === "ladmin")!, id: "lsa2", email: "user-2@example.com", name: "Second Admin" };
    logins.tables.logins.push(second);
    logins.counts.logins = logins.tables.logins.length;
    logins.schedules = [...(logins.schedules ?? []), X];
    logins.links = [...(logins.links ?? []), { scheduleId: X, userId: "ux", loginId: "lsa2" }];
    logins.counts.links = logins.links.length;

    // A fresh server: nothing in the first schedule, no logins.
    await q("BEGIN");
    await q("SET LOCAL session_replication_role = replica");
    await q(`DELETE FROM public.users`);
    await q(`DELETE FROM public.groups`);
    await q(`DELETE FROM yosched_dir.logins`);
    await q("COMMIT");
    forgetScheduleList();

    // 1. The logins backup: the first schedule's and its company's flags are ignored.
    const r1 = await svc.restoreFirstRun(await encodeBackup(logins, PASS), PASS, null);
    expect(r1.kind).toBe("directory");
    expect((await q(`SELECT "deletedAt", "deletedWithCompany" FROM yosched_dir.schedules WHERE id = $1`, [MAIN])).rows[0]).toEqual({ deletedAt: null, deletedWithCompany: false });
    expect((await q(`SELECT "deletedAt" FROM yosched_dir.companies WHERE id = $1`, [MAIN_CO])).rows[0]).toEqual({ deletedAt: null });

    // 2. The first schedule's backup ("initial"): its administrator counts (the first schedule always does).
    await runInSchedule(first, () => svc.restoreBackup(Buffer.alloc(0), "", "initial", null, schedulePayload));
    forgetScheduleList();

    // 3. Sign in.
    const { loginMaySignIn, schedulesForLogin, getDirEpoch } = await import("@/lib/directory/logins");
    expect(await loginMaySignIn("ladmin")).toBe(true);
    expect((await schedulesForLogin("ladmin")).map((s) => s.id)).toEqual([MAIN]);
    expect((await findScheduleBySlugs("main", "main"))?.deleted).toBe(false);

    // 4. Rebuild the others: X comes back deleted with its company, so it counts for nobody's sign-in.
    const { rebuildFromLoginsBackup } = await import("@/lib/directory/rebuild");
    const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = 'ladmin'`)).rows[0].sessionVersion as number;
    const r = await rebuildFromLoginsBackup({ loginId: "ladmin", sv, ep: await getDirEpoch() }, logins);
    expect(r).toMatchObject({ companies: 1, schedules: 1, done: [X], unfinished: [] });
    expect((await q(`SELECT "deletedAt" IS NOT NULL AS d, "deletedWithCompany" AS w, status FROM yosched_dir.schedules WHERE id = $1`, [X])).rows[0]).toEqual({ d: true, w: true, status: "ready" });
    expect((await q(`SELECT "deletedAt" IS NOT NULL AS d FROM yosched_dir.companies WHERE id = $1`, [GONE])).rows[0]).toEqual({ d: true });
    expect((await schedulesForLogin("ladmin")).map((s) => s.id)).toEqual([MAIN]);
    expect(await loginMaySignIn("lsa2")).toBe(true); // a server administrator (the role alone signs in)
  }, 120_000);
});
