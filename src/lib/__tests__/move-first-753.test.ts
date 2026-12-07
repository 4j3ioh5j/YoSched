import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Client } from "pg";
import { startTestPg, type TestPg } from "./pg-harness";
import { loadMigrationsFromDisk } from "@/lib/directory/schedule-migrate";

// Card #753 slice C (C1.7): the tool that moves the first schedule's data out of schema public into its
// own area (C2's deploy runs it, the app stopped). The real deploy tool runs (tsx prisma/deploy-schedules.ts
// move-first, which builds the new area from prisma/migrations as provisioning does), on a private embedded Postgres
// (never the live database), with a private HOME and backup folder. Then the moved first schedule is an
// ordinary one: it backs up and restores, and it and its company can be deleted and erased.

const ROOT = path.resolve(__dirname, "../../..");
const MAIN = "smain0000000000000000000";
const MOVED = `s_${MAIN}`;
const CO = "cmain0000000000000000000";
const PASS = "a long enough passphrase";
let pg: TestPg;
let home: string;
let backups: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const schemaName = async () => (await q(`SELECT "schemaName" FROM yosched_dir.schedules WHERE id = $1`, [MAIN])).rows[0].schemaName as string;
const AUTO = ["YoSched auto 2026-12-01 0101 UTC.yosched-backup", "YoSched auto 2026-12-02 0101 UTC.yosched-backup", "pre-restore-2026-12-03.yosched-backup", "YoSched auto 2026-12-04 0101 UTC.yosched-backup.partial"];

function moveFirst(env: Record<string, string> = {}, cmd = "move-first"): { code: number | null; out: string } {
  const r = spawnSync("npx", ["tsx", "prisma/deploy-schedules.ts", cmd], {
    cwd: ROOT, encoding: "utf8", timeout: 300_000,
    env: { PATH: process.env.PATH ?? "", HOME: home, DATABASE_URL: pg.url, YOSCHED_BACKUP_DIR: backups, ...env } as unknown as NodeJS.ProcessEnv,
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}
/** Back to the state before any move: the row says public, no moved area, the files in the root. */
async function unmove() {
  await q(`UPDATE yosched_dir.schedules SET "schemaName" = 'public' WHERE id = $1`, [MAIN]);
  await q(`DROP SCHEMA IF EXISTS ${MOVED} CASCADE`);
  rmSync(path.join(backups, "schedules"), { recursive: true, force: true });
  for (const f of AUTO) writeFileSync(path.join(backups, f), `file ${f}`);
  const { forgetScheduleList } = await import("@/lib/directory/schedules");
  forgetScheduleList();
}
/** Every table of public, hashed (whole rows): public must be left exactly as it was. */
async function publicHash(): Promise<string> {
  const { compareSchemas } = await import("@/lib/deploy/move-first-schedule");
  void compareSchemas;
  const tables = (await q(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)).rows.map((r) => r.tablename as string);
  const parts: string[] = [];
  for (const t of tables) parts.push(`${t}:${(await q(`SELECT md5(coalesce(string_agg(to_jsonb(x)::text, ',' ORDER BY to_jsonb(x)::text), '')) h FROM public."${t}" x`)).rows[0].h}`);
  return parts.join("|");
}
async function client(): Promise<Client> { const c = pg.newClient(); await c.connect(); return c; }
async function actor(id = "ladmin") {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0].sessionVersion as number;
  return { loginId: id, sv, ep: await getDirEpoch() };
}

beforeAll(async () => {
  home = mkdtempSync(path.join(tmpdir(), "yosched-move753-home-"));
  backups = mkdtempSync(path.join(tmpdir(), "yosched-move753-bk-"));
  process.env.YOSCHED_BACKUP_DIR = backups;
  pg = await startTestPg(["public"], ["public"], async (admin, schema) => {
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Admin', ARRAY['users:view','users:edit'], 3, now()), ('gstaff', 'Staff', ARRAY['schedule:view'], 1, now())`);
    // Credentials and session versions in users (the engine blanks them; the move copies them).
    await admin.query(`INSERT INTO users (id, name, "groupId", "isActive", "loginId", email, "passwordHash", "failedAttempts", "mustChangePassword", "sessionVersion", "updatedAt") VALUES
      ('ufirst', 'First', 'gadmin', true, 'ladmin', 'user-1@example.com', 'old-hash', 2, true, 7, now()),
      ('ustaff', 'Staff', 'gstaff', true, NULL, NULL, NULL, 0, false, 3, now())`);
    await admin.query(`INSERT INTO employment_types (id, name, "updatedAt") VALUES ('et1', 'Full time', now())`);
    await admin.query(`INSERT INTO staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES ('st1', 'Pat', 'PT', 'et1', now()), ('st2', 'Lee', 'LE', 'et1', now())`);
    await admin.query(`INSERT INTO backup_settings (id, "autoEnabled", "publicKey", "keyId", "keyCreatedAt", "verifiedAt", "updatedAt") VALUES ('default', true, 'pk-753', 'kid-753', now(), now(), now())
      ON CONFLICT (id) DO UPDATE SET "autoEnabled" = true, "publicKey" = 'pk-753', "keyId" = 'kid-753', "keyCreatedAt" = now(), "verifiedAt" = now()`);
    await admin.query(`INSERT INTO backup_status (id, "lastBackupAt", "lastAutoSuccessAt", "updatedAt") VALUES ('default', now(), now(), now()) ON CONFLICT (id) DO UPDATE SET "lastBackupAt" = now()`);
    await admin.query(`INSERT INTO login_logs (id, email, "userId", success) VALUES ('ll1', 'user-1@example.com', 'ufirst', true), ('ll2', 'user-2@example.com', NULL, false)`);
    await admin.query(`INSERT INTO user_activity ("userId", "lastSeen") VALUES ('ufirst', now())`);
    await admin.query(`INSERT INTO auth_state (id, epoch, "updatedAt") VALUES ('default', 'epoch-753', now()) ON CONFLICT (id) DO UPDATE SET epoch = 'epoch-753'`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES ('ladmin', 'user-1@example.com', 'Server Admin', 'hash-1', true, now())`);
  await q(`INSERT INTO yosched_dir.auth_state ("id", "epoch", "updatedAt") VALUES ('default', 'dir-epoch', now()) ON CONFLICT ("id") DO NOTHING`);
  mkdirSync(path.join(backups, "directory"));
  writeFileSync(path.join(backups, "directory", "logins.yosched-backup"), "directory file");
  writeFileSync(path.join(backups, "setup-code"), "code");
  writeFileSync(path.join(backups, "my.yosched-key"), "key");
  for (const f of AUTO) writeFileSync(path.join(backups, f), `file ${f}`);
  const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
  setScheduleLoaderForTests(null);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll().catch(() => {});
  await closeDirPrisma();
  await pg?.stop();
  rmSync(home, { recursive: true, force: true });
  rmSync(backups, { recursive: true, force: true });
}, 60_000);

describe("card #753 C1.7: moving the first schedule out of public", () => {
  it("a tool that can't reach the database exits 10 (nothing moved), not a bare failure", async () => {
    const r = moveFirst({ DATABASE_URL: "postgresql://user-1@127.0.0.1:1/none" });
    expect(r.code, r.out).toBe(10);
    expect(r.out).toMatch(/ABORT/);
    expect(await schemaName()).toBe("public");
  }, 120_000);

  it("the real deploy tool moves it: every table equal (excluded tables and sign-in columns too), public untouched, files in its folder", async () => {
    const before = await publicHash();
    const r = moveFirst();
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/moved to its own storage area/);
    expect(await schemaName()).toBe(MOVED);
    const { compareSchemas } = await import("@/lib/deploy/move-first-schedule");
    const c = await client();
    try { expect(await compareSchemas(c)).toEqual([]); } finally { await c.end(); }
    expect(await publicHash()).toBe(before);
    // What the backup engine leaves out, checked one by one (red with a payload-only copy).
    for (const t of ["backup_status", "login_logs", "user_activity", "auth_state"]) {
      expect((await q(`SELECT count(*)::int n FROM ${MOVED}."${t}"`)).rows[0].n, t).toBe((await q(`SELECT count(*)::int n FROM public."${t}"`)).rows[0].n);
      expect((await q(`SELECT count(*)::int n FROM ${MOVED}."${t}"`)).rows[0].n, t).toBeGreaterThan(0);
    }
    expect((await q(`SELECT id, email, "passwordHash", "failedAttempts", "mustChangePassword", "sessionVersion" FROM ${MOVED}.users ORDER BY id`)).rows)
      .toEqual((await q(`SELECT id, email, "passwordHash", "failedAttempts", "mustChangePassword", "sessionVersion" FROM public.users ORDER BY id`)).rows);
    // Its own migration ledger, from its migrate.
    expect((await q(`SELECT count(*)::int n FROM ${MOVED}."_prisma_migrations"`)).rows[0].n).toBeGreaterThan(100);
    // A later deploy's `prisma migrate deploy` on the moved area (migrate-others) finds every migration
    // applied, checksums included: nothing pending, nothing refused.
    const later = spawnSync("npx", ["prisma", "migrate", "deploy"], { cwd: ROOT, encoding: "utf8", timeout: 300_000, env: { ...process.env, DATABASE_URL: `${pg.url}?schema=${MOVED}` } });
    expect(later.status, later.stderr).toBe(0);
    expect(later.stdout + later.stderr).toMatch(/No pending migrations/);
    // Files: the backups (and a partial) into schedules/<id>/; the rest stays.
    expect(readdirSync(path.join(backups, "schedules", MAIN)).sort()).toEqual([...AUTO].sort());
    expect(readdirSync(backups).sort()).toEqual(["directory", "my.yosched-key", "schedules", "setup-code"]);
    expect(readdirSync(path.join(backups, "directory"))).toEqual(["logins.yosched-backup"]);
    // A second run changes nothing.
    const again = moveFirst();
    expect(again.code, again.out).toBe(0);
    expect(again.out).toMatch(/already in its own storage area/);
  }, 600_000);

  it("the app reads the moved schedule; its backup validates and restores there; its folder is schedules/<id>/", async () => {
    const svc = await import("@/lib/backup/service");
    const { runInScheduleId } = await import("@/lib/schedule-context");
    const { forgetScheduleList } = await import("@/lib/directory/schedules");
    const { encodeBackup } = await import("@/lib/backup/format");
    forgetScheduleList();
    const { prisma } = await import("@/lib/prisma");
    expect(await runInScheduleId(MAIN, () => prisma.staff.count())).toBe(2);
    expect(svc.scheduleBackupDir({ id: MAIN, schemaName: MOVED })).toBe(path.join(backups, "schedules", MAIN));
    const payload = await runInScheduleId(MAIN, () => svc.snapshotPayload());
    await q(`DELETE FROM ${MOVED}.staff WHERE id = 'st2'`);
    const r = await runInScheduleId(MAIN, async () => svc.restoreBackup(await encodeBackup(payload, PASS), PASS, "replace"));
    expect(r.safetyFile && path.dirname(r.safetyFile)).toBe(path.join(backups, "schedules", MAIN));
    expect((await q(`SELECT count(*)::int n FROM ${MOVED}.staff`)).rows[0].n).toBe(2);
    expect((await q(`SELECT "publicKey" FROM ${MOVED}.backup_settings`)).rows[0].publicKey).toBe("pk-753");
  }, 300_000);

  it("a stop after the area was made, before the commit: nothing changed, and the next run moves it", async () => {
    await unmove();
    const { moveFirstSchedule } = await import("@/lib/deploy/move-first-schedule");
    const c = await client();
    try {
      const migrations = loadMigrationsFromDisk(path.join(ROOT, "prisma/migrations"));
      await expect(moveFirstSchedule(c, { migrations, backupRoot: backups, hooks: { afterSchema: async () => { throw new Error("killed"); } } })).rejects.toThrow(/killed/);
      expect(await schemaName()).toBe("public");
      expect((await q(`SELECT to_regnamespace($1) IS NOT NULL t`, [MOVED])).rows[0].t).toBe(true);
      expect(existsSync(path.join(backups, AUTO[0]))).toBe(true);
    } finally { await c.end(); }
    const r = moveFirst();
    expect(r.code, r.out).toBe(0);
    expect(await schemaName()).toBe(MOVED);
  }, 600_000);

  it("a difference found by the check (a changed row, a dropped column) rolls everything back: exit 10 through the tool", async () => {
    const { moveFirstSchedule, MoveNotDoneError } = await import("@/lib/deploy/move-first-schedule");
    const migrations = loadMigrationsFromDisk(path.join(ROOT, "prisma/migrations"));
    for (const plant of [
      `UPDATE ${MOVED}.staff SET name = 'Changed' WHERE id = 'st1'`,
      `UPDATE ${MOVED}.backup_status SET "lastAutoError" = 'x'`,
      `ALTER TABLE ${MOVED}.login_logs DROP COLUMN "userAgent"`,
      `CREATE TABLE ${MOVED}.extra_753 (id int)`, // a table only the new area has: the compare's table list
    ]) {
      await unmove();
      const c = await client();
      try {
        await expect(moveFirstSchedule(c, { migrations, backupRoot: backups, hooks: { beforeVerify: async (x) => { await x.query(plant); } } }))
          .rejects.toBeInstanceOf(MoveNotDoneError);
      } finally { await c.end(); }
      expect(await schemaName(), plant).toBe("public");
      expect(existsSync(path.join(backups, AUTO[0]))).toBe(true);
    }
    // Through the tool: a table public has and the new area doesn't.
    await unmove();
    await q(`CREATE TABLE public.extra_753 (id int)`);
    try {
      const r = moveFirst();
      expect(r.code, r.out).toBe(10);
      // A table only public has: the copy's own check (the restore validator) refuses it before the compare.
      expect(r.out).toMatch(/extra_753/);
      expect(await schemaName()).toBe("public");
    } finally { await q(`DROP TABLE public.extra_753`); }
  }, 900_000);

  it("a stop after the commit, before the files: the next run finishes the files; a folder that can't be made exits 11", async () => {
    await unmove();
    const { moveFirstSchedule } = await import("@/lib/deploy/move-first-schedule");
    const migrations = loadMigrationsFromDisk(path.join(ROOT, "prisma/migrations"));
    const c = await client();
    try {
      await expect(moveFirstSchedule(c, { migrations, backupRoot: backups, hooks: { afterCommit: async () => { throw new Error("killed"); } } })).rejects.toThrow(/killed/);
    } finally { await c.end(); }
    expect(await schemaName()).toBe(MOVED);
    expect(existsSync(path.join(backups, AUTO[0]))).toBe(true);
    // The schedule's folder can't be made (a file holds its name): moved, files left -> 11.
    writeFileSync(path.join(backups, "schedules"), "in the way");
    try {
      const r = moveFirst();
      expect(r.code, r.out).toBe(11);
      expect(await schemaName()).toBe(MOVED);
    } finally { rmSync(path.join(backups, "schedules"), { force: true }); }
    const r = moveFirst();
    expect(r.code, r.out).toBe(0);
    expect(readdirSync(path.join(backups, "schedules", MAIN)).sort()).toEqual([...AUTO].sort());
  }, 600_000);

  // Card #753 C2 (review warning on C1): a COMMIT whose answer never comes may still have committed. The move reads
  // the row again on a NEW connection, after the transaction ended, and goes on from what it finds.
  /** The move's connection, but its COMMIT fails: "lost" commits for real and then fails (the answer lost with the
   *  connection); "refused" rolls back and fails. */
  function failingCommit(c: Client, mode: "lost" | "refused"): Client {
    return new Proxy(c, {
      get(t, prop) {
        if (prop === "query") {
          return async (sql: unknown, ...rest: unknown[]) => {
            if (sql === "COMMIT") {
              await t.query(mode === "lost" ? "COMMIT" : "ROLLBACK");
              throw new Error("Connection terminated unexpectedly");
            }
            return (t.query as (...a: unknown[]) => unknown)(sql, ...rest);
          };
        }
        const v = Reflect.get(t, prop, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
  }
  async function moveWith(mode: "lost" | "refused", reread?: () => Promise<string | null>) {
    const { moveFirstSchedule } = await import("@/lib/deploy/move-first-schedule");
    const migrations = loadMigrationsFromDisk(path.join(ROOT, "prisma/migrations"));
    const c = await client();
    try { return await moveFirstSchedule(failingCommit(c, mode), { migrations, backupRoot: backups, reread }); } finally { await c.end(); }
  }

  it("a COMMIT that fails and didn't commit: not moved (10), the files stay", async () => {
    const { rereadFirstStorage, moveExitCode } = await import("@/lib/deploy/move-first-schedule");
    await unmove();
    const err = await moveWith("refused", () => rereadFirstStorage(client)).catch((e) => e);
    expect(err?.name).toBe("MoveNotDoneError");
    expect(await moveExitCode(err)).toBe(10);
    expect(await schemaName()).toBe("public");
    expect(existsSync(path.join(backups, AUTO[0]))).toBe(true);
    // What deploy.sh reads after a move that ended with another code.
    const w = moveFirst({}, "first-storage");
    expect(w.code, w.out).toBe(0);
    expect(w.out).toMatch(/^first-storage=public$/m);
  }, 600_000);

  it("a COMMIT whose answer is lost and a row that can't be read again: unknown (12), never 'not moved'", async () => {
    const { moveExitCode } = await import("@/lib/deploy/move-first-schedule");
    await unmove();
    const err = await moveWith("lost", async () => { throw new Error("no connection"); }).catch((e) => e);
    expect(err?.name).toBe("MoveOutcomeUnknownError");
    expect(await moveExitCode(err)).toBe(12);
    expect(await schemaName()).toBe(MOVED); // it did commit
    // The tool's mapping for an error the move didn't classify: the row read again decides.
    expect(await moveExitCode(new Error("x"), async () => MOVED)).toBe(11);
    expect(await moveExitCode(new Error("x"), async () => "public")).toBe(10);
    expect(await moveExitCode(new Error("x"), async () => { throw new Error("down"); })).toBe(12);
    expect(await moveExitCode(new Error("x"))).toBe(12);
  }, 600_000);

  it("the row read again waits for a transaction that holds it, and reads what it committed", async () => {
    const { rereadFirstStorage } = await import("@/lib/deploy/move-first-schedule");
    await unmove();
    const holder = await client();
    try {
      await holder.query("BEGIN");
      await holder.query(`UPDATE yosched_dir.schedules SET "schemaName" = $2 WHERE id = $1`, [MAIN, MOVED]);
      let settled = false;
      const read = rereadFirstStorage(client).finally(() => { settled = true; });
      await new Promise((r) => setTimeout(r, 1500));
      expect(settled).toBe(false); // still waiting for the commit
      await holder.query("COMMIT");
      expect(await read).toBe(MOVED);
    } finally { await holder.query("ROLLBACK").catch(() => {}); await holder.end(); }
  }, 120_000);

  it("a COMMIT whose answer is lost but that committed: moved, and the files move (exit 0 path)", async () => {
    const { rereadFirstStorage } = await import("@/lib/deploy/move-first-schedule");
    await unmove();
    const r = await moveWith("lost", () => rereadFirstStorage(client));
    expect(r).toMatchObject({ moved: true, filesLeft: [] });
    expect(r.filesMoved).toBe(AUTO.length);
    expect(await schemaName()).toBe(MOVED);
    expect(readdirSync(path.join(backups, "schedules", MAIN)).sort()).toEqual([...AUTO].sort());
    const w = moveFirst({}, "first-storage");
    expect(w.code, w.out).toBe(0);
    expect(w.out).toMatch(/^first-storage=moved$/m);
    // A database it can't reach: no line, a failing exit (deploy.sh then says it couldn't be read).
    const x = moveFirst({ DATABASE_URL: "postgresql://user-1@127.0.0.1:1/none" }, "first-storage");
    expect(x.code).not.toBe(0);
    expect(x.out).not.toMatch(/first-storage=/);
  }, 600_000);

  it("after the move the first schedule is ordinary: deleted, restored from Deleted, erased with its company; the logins backup validates at each step; zero companies passes the deploy check", async () => {
    const { deleteSchedule, restoreSchedule, deleteCompany } = await import("@/lib/directory/delete");
    const { eraseCompany, erasePreview } = await import("@/lib/directory/erase");
    const svc = await import("@/lib/backup/service");
    const { validateDirectoryPayload } = await import("@/lib/backup/directory");
    const { readySchemasForDeploy } = await import("@/lib/deploy/schedules-deploy");
    const { forgetScheduleList } = await import("@/lib/directory/schedules");
    const valid = async () => { const p = await svc.directoryPayload(); expect(() => validateDirectoryPayload(structuredClone(p), p.migrations)).not.toThrow(); return p; };
    expect(await schemaName()).toBe(MOVED);
    const preMove = await valid(); // a logins file made now (smain in its own area)
    expect(preMove.directory!.schedules.find((s) => s.id === MAIN)!.schemaName).toBe(MOVED);
    const name = (await q(`SELECT name FROM yosched_dir.schedules WHERE id = $1`, [MAIN])).rows[0].name;
    await deleteSchedule(await actor(), { scheduleId: MAIN, confirmName: name });
    forgetScheduleList();
    await valid();
    await restoreSchedule(await actor(), { scheduleId: MAIN });
    forgetScheduleList();
    await valid();
    const coName = (await q(`SELECT name FROM yosched_dir.companies WHERE id = $1`, [CO])).rows[0].name;
    await deleteCompany(await actor(), { companyId: CO, confirmName: coName });
    forgetScheduleList();
    const preview = await erasePreview("company", CO);
    expect(preview).toMatchObject({ kind: "company", id: CO, schedules: [{ name: "Main" }] });
    await eraseCompany(await actor(), { companyId: CO, confirmName: coName });
    forgetScheduleList();
    expect((await q(`SELECT status FROM yosched_dir.schedules WHERE id = $1`, [MAIN])).rows[0].status).toBe("erased");
    expect((await q(`SELECT to_regnamespace($1) IS NOT NULL t`, [MOVED])).rows[0].t).toBe(false);
    expect((await q(`SELECT count(*)::int n FROM public.staff`)).rows[0].n).toBe(2); // public's pre-move copy stays
    const after = await valid();
    expect(after.directory!.erased!.schedules.map((s) => s.id)).toContain(MAIN);
    expect(await readySchemasForDeploy({
      query: async <T,>(sql: string, ...p: unknown[]) => (await q(sql, p)).rows as T[],
      exec: async (sql: string, ...p: unknown[]) => (await q(sql, p)).rowCount ?? 0,
    })).toEqual([]);
  }, 600_000);
});
