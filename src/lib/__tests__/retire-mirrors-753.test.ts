import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #753 slice B: the card-612 copies between the directory and the first schedule end (both
// directions in the directory migration, which deploy.sh runs first), and a usable server
// administrator is a login with isServerAdmin, an email and a password: a schedule's users rows and
// groups no longer count. Real migrations on a private Postgres.

const ROOT = path.resolve(__dirname, "../../..");
const DIR_MIG = "20261212000000_retire_mirrors_753";
const SCHED_MIG = "20261227000000_retire_mirrors_753";
const dirSql = () => readFileSync(path.join(ROOT, "prisma/dir/migrations", DIR_MIG, "migration.sql"), "utf8");

const PRE_612 = async (admin: import("pg").Client, schema: string) => {
  if (schema !== "public") return;
  // A first schedule from before card #612: credentials in users (the schedule migration copies them).
  await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES
    ('gadmin', 'Administrators', ARRAY['users:view','users:edit'], 3, now()),
    ('gstaff', 'Staff', ARRAY['schedule:view'], 1, now())`);
  await admin.query(`INSERT INTO users (id, email, name, "passwordHash", "totpSecret", "totpEnabled", "groupId", "isActive", "sessionVersion", "failedAttempts", "mustChangePassword", "updatedAt") VALUES
    ('uadmin', 'user-1@example.com', 'Admin', 'hash-a', NULL, false, 'gadmin', true, 3, 0, false, now()),
    ('ustaff', 'user-2@example.com', 'Staff', 'hash-s', 'totp-s', true, 'gstaff', true, 0, 2, true, now())`);
  await admin.query(`INSERT INTO auth_state (id, epoch, "updatedAt") VALUES ('default', 'epoch-0', now())`);
};

const triggers = async (q: (s: string, p?: unknown[]) => Promise<import("pg").QueryResult>) =>
  (await q(`SELECT n.nspname || '.' || c.relname || ':' || t.tgname AS x FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT t.tgisinternal
              AND t.tgname IN ('logins_mirror_to_users','server_settings_mirror','users_mirror_to_login','prefs_mirror_to_server_settings','prefs_fill_from_server_settings')
            ORDER BY 1`)).rows.map((r) => r.x as string);

describe("after the migrations (a server upgraded from before card #612)", () => {
  let db: TestPg;
  const q = (sql: string, params: unknown[] = []) => db.admin.query(sql, params);
  const user = async (id: string) => (await q(`SELECT * FROM public.users WHERE id = $1`, [id])).rows[0];
  const login = async (id: string) => (await q(`SELECT * FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0];

  beforeAll(async () => { db = await startTestPg(["public", "s_b"], ["public", "s_b"], PRE_612); }, 180_000);
  afterAll(async () => { await db?.stop(); }, 60_000);

  it("the logins were copied, then the first schedule's sign-in columns were blanked (sessionVersion kept)", async () => {
    expect((await login("ustaff")).passwordHash).toBe("hash-s");
    expect((await login("uadmin")).isServerAdmin).toBe(true);
    const u = await user("ustaff");
    expect([u.email, u.passwordHash, u.totpSecret, u.totpEnabled, u.failedAttempts, u.lockedUntil, u.mustChangePassword, u.loginId])
      .toEqual([null, null, null, false, 0, null, false, "ustaff"]);
    expect((await user("uadmin")).sessionVersion).toBe(3);
  });

  it("no copy trigger is left anywhere", async () => {
    expect(await triggers(q)).toEqual([]);
    const fns = (await q(`SELECT proname FROM pg_proc WHERE proname IN ('mirror_login_to_users','mirror_server_settings','mirror_users_to_login','mirror_prefs_to_server_settings','fill_prefs_from_server_settings')`)).rows;
    expect(fns).toEqual([]);
  });

  it("a login's password, email and two-factor change leaves the users row blank", async () => {
    await q(`UPDATE yosched_dir.logins SET "passwordHash" = 'hash-s2', "email" = 'user-3@example.com', "totpEnabled" = false, "sessionVersion" = 9 WHERE id = 'ustaff'`);
    const u = await user("ustaff");
    expect([u.email, u.passwordHash, u.sessionVersion]).toEqual([null, null, 0]);
  });

  it("a users row with an email makes no login, and editing one changes no login", async () => {
    await q(`INSERT INTO public.users (id, email, name, "passwordHash", "groupId", "isActive", "updatedAt") VALUES ('unew', 'user-4@example.com', 'New', 'hash-n', 'gstaff', true, now())`);
    expect(await login("unew")).toBeUndefined();
    await q(`UPDATE public.users SET "passwordHash" = 'stale', "sessionVersion" = 0, name = 'Renamed' WHERE id = 'ustaff'`);
    const l = await login("ustaff");
    expect([l.passwordHash, l.sessionVersion]).toEqual(["hash-s2", 9]);
    await q(`DELETE FROM public.users WHERE id = 'unew'`);
  });

  it("changing the sign-in rules leaves the first schedule's old copy alone; a new prefs row keeps its own values", async () => {
    await q(`INSERT INTO public.scheduling_preferences (id, "requireTotp", "deviceTrustDays") VALUES ('default', false, 30) ON CONFLICT (id) DO UPDATE SET "requireTotp" = false, "deviceTrustDays" = 30`);
    await q(`UPDATE yosched_dir.server_settings SET "requireTotp" = true, "deviceTrustDays" = 7 WHERE id = 'default'`);
    const p = (await q(`SELECT "requireTotp", "deviceTrustDays" FROM public.scheduling_preferences WHERE id = 'default'`)).rows[0];
    expect(p).toEqual({ requireTotp: false, deviceTrustDays: 30 });
    await q(`UPDATE public.scheduling_preferences SET "requireTotp" = false, "deviceTrustDays" = 90`);
    const s = (await q(`SELECT "requireTotp", "deviceTrustDays" FROM yosched_dir.server_settings WHERE id = 'default'`)).rows[0];
    expect(s).toEqual({ requireTotp: true, deviceTrustDays: 7 });
  });

  it("both migrations run again without changing anything", async () => {
    const before = (await q(`SELECT * FROM yosched_dir.logins ORDER BY id`)).rows;
    await q(dirSql());
    await db.inSchema("public", readFileSync(path.join(ROOT, "prisma/migrations", SCHED_MIG, "migration.sql"), "utf8"));
    expect((await q(`SELECT * FROM yosched_dir.logins ORDER BY id`)).rows).toEqual(before);
    expect(await triggers(q)).toEqual([]);
  });

  describe("a usable server administrator needs no schedule access", () => {
    it("removing the only one's schedule access, user management and users row all succeed", async () => {
      await q(`UPDATE public.users SET "groupId" = 'gstaff' WHERE id = 'uadmin'`);
      await q(`UPDATE public.groups SET permissions = ARRAY['users:view'] WHERE id = 'gadmin'`);
      await q(`UPDATE public.users SET "isActive" = false WHERE id = 'uadmin'`);
      await q(`DELETE FROM public.users WHERE id = 'uadmin'`);
      expect((await q(`SELECT count(*)::int AS n FROM public.users WHERE "loginId" = 'uadmin'`)).rows[0].n).toBe(0);
      expect((await login("uadmin")).isServerAdmin).toBe(true);
    });

    it("the last one can't be demoted, deleted, or lose their email or password", async () => {
      for (const sql of [
        `UPDATE yosched_dir.logins SET "isServerAdmin" = false WHERE id = 'uadmin'`,
        `DELETE FROM yosched_dir.logins WHERE id = 'uadmin'`,
        `UPDATE yosched_dir.logins SET "email" = NULL WHERE id = 'uadmin'`,
        `UPDATE yosched_dir.logins SET "passwordHash" = NULL WHERE id = 'uadmin'`,
      ]) {
        await expect(q(sql)).rejects.toMatchObject({ code: "P0612" });
      }
      expect((await login("uadmin")).isServerAdmin).toBe(true);
    });

    it("with a second usable one, one may go; one without a password doesn't count", async () => {
      await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES ('lnopw', 'user-5@example.com', 'No password', NULL, true, now())`);
      await expect(q(`UPDATE yosched_dir.logins SET "isServerAdmin" = false WHERE id = 'uadmin'`)).rejects.toMatchObject({ code: "P0612" });
      // An unusable one changing (not the protected member) is never checked.
      await q(`UPDATE yosched_dir.logins SET "name" = 'Still no password', "email" = NULL WHERE id = 'lnopw'`);
      await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES ('ladmin2', 'user-6@example.com', 'Second', 'hash-2', true, now())`);
      await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = false WHERE id = 'uadmin'`);
      await expect(q(`DELETE FROM yosched_dir.logins WHERE id = 'ladmin2'`)).rejects.toMatchObject({ code: "P0612" });
      await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = true WHERE id = 'uadmin'`);
      await q(`DELETE FROM yosched_dir.logins WHERE id IN ('ladmin2', 'lnopw')`);
    });
  });
});

describe("the deploy's mixed window: new directory migrations, old schedule migrations", () => {
  let db: TestPg;
  const q = (sql: string, params: unknown[] = []) => db.admin.query(sql, params);
  const login = async (id: string) => (await q(`SELECT "passwordHash", "totpEnabled", "totpSecret", "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0];
  /** An ordinary schedule edit by the previous build: a rename of the linked row, and a new row with an email. */
  const oldBuildEdits = async (tag: string) => {
    await q(`UPDATE public.users SET name = $1 WHERE id = 'ustaff'`, [`Staff ${tag}`]);
    await q(`INSERT INTO public.users (id, email, name, "passwordHash", "groupId", "isActive", "updatedAt") VALUES ($1, $2, 'New', 'hash-n', 'gstaff', true, now())`, [`unew-${tag}`, `user-${tag}@example.com`]);
  };
  const directoryChange = (hash: string, sv: number) =>
    q(`UPDATE yosched_dir.logins SET "passwordHash" = $1, "totpEnabled" = true, "totpSecret" = 'totp-new', "sessionVersion" = $2 WHERE id = 'ustaff'`, [hash, sv]);

  beforeAll(async () => {
    db = await startTestPg(["public", "s_b"], ["public", "s_b"], PRE_612, { dirBefore: DIR_MIG, scheduleBefore: SCHED_MIG });
    await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ('sb000000000000000000000', 'cmain0000000000000000000', 'b', 'B', 's_b', 'ready', now())`);
  }, 180_000);
  afterAll(async () => { await db?.stop(); }, 60_000);

  it("the old database has every copy trigger (the test starts where a deploy starts)", async () => {
    expect(await triggers(q)).toEqual([
      "public.scheduling_preferences:prefs_fill_from_server_settings",
      "public.scheduling_preferences:prefs_mirror_to_server_settings",
      "public.users:users_mirror_to_login",
      "s_b.scheduling_preferences:prefs_fill_from_server_settings",
      "s_b.scheduling_preferences:prefs_mirror_to_server_settings",
      "s_b.users:users_mirror_to_login",
      "yosched_dir.logins:logins_mirror_to_users",
      "yosched_dir.server_settings:server_settings_mirror",
    ]);
  });

  it("a failure half way through the directory migration leaves every trigger in place", async () => {
    const c = db.newClient();
    await c.connect();
    try {
      await expect(c.query(dirSql().replace(/\nCOMMIT;\s*$/, "\nSELECT 1 / 0;\nCOMMIT;\n"))).rejects.toThrow(/division by zero/);
      await c.query("ROLLBACK");
    } finally { await c.end(); }
    expect(await triggers(q)).toHaveLength(8);
  });

  it("with both directions live, an old-build edit copies nothing stale back (the steps are meaningful)", async () => {
    await directoryChange("hash-live", 5);
    await oldBuildEdits("a");
    expect(await login("ustaff")).toEqual({ passwordHash: "hash-live", totpEnabled: true, totpSecret: "totp-new", sessionVersion: 5 });
  });

  it("probe: with only the directory -> schedule copy dropped, the same edit rolls the login back", async () => {
    await q(`DROP TRIGGER logins_mirror_to_users ON yosched_dir.logins`);
    await directoryChange("hash-probe", 6);
    await oldBuildEdits("b");
    expect(await login("ustaff")).toEqual({ passwordHash: "hash-live", totpEnabled: true, totpSecret: "totp-new", sessionVersion: 5 });
  });

  it("the directory migration waits for a directory write holding a schedule's tables, and doesn't deadlock it", async () => {
    const w = db.newClient();
    const m = db.newClient();
    await w.connect(); await m.connect();
    try {
      // A directory write, in dirWrite's order: the schedule's tables first, then the logins rows.
      await w.query(`BEGIN; SET LOCAL lock_timeout = '10s'; LOCK TABLE public.users IN ROW EXCLUSIVE MODE`);
      const migrating = m.query(dirSql());
      await new Promise((r) => setTimeout(r, 500));
      await w.query(`SELECT 1 FROM yosched_dir.logins WHERE id = 'ustaff' FOR UPDATE`);
      await w.query(`UPDATE yosched_dir.logins SET "passwordHash" = 'hash-new', "sessionVersion" = 7 WHERE id = 'ustaff'`);
      await w.query("COMMIT");
      await migrating;
    } finally { await w.end(); await m.end(); }
    expect(await triggers(q)).toEqual([]);
  }, 30_000);

  it("after it, before the schedule migration: an old-build edit keeps the new password, two-factor and session version, and makes no login", async () => {
    await directoryChange("hash-new2", 8);
    await oldBuildEdits("c");
    expect(await login("ustaff")).toEqual({ passwordHash: "hash-new2", totpEnabled: true, totpSecret: "totp-new", sessionVersion: 8 });
    expect((await q(`SELECT count(*)::int AS n FROM yosched_dir.logins WHERE id = 'unew-c'`)).rows[0].n).toBe(0);
  });

  it("a schedule the old build makes in the window (its own migration list) gets a copy trigger that does nothing there", async () => {
    await q(`CREATE SCHEMA s_late`);
    await db.inSchema("s_late", `CREATE TABLE "groups" (LIKE public."groups" INCLUDING ALL); CREATE TABLE "users" (LIKE public."users" INCLUDING ALL);\n`
      + readFileSync(path.join(ROOT, "prisma/migrations/20261225000000_logins_612/migration.sql"), "utf8"));
    expect((await q(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'users_mirror_to_login' AND tgrelid = 's_late.users'::regclass`)).rows[0].n).toBe(1);
    await q(`INSERT INTO s_late.users (id, email, name, "passwordHash", "groupId", "isActive", "updatedAt") VALUES ('ulate', 'user-9@example.com', 'Late', 'hash-l', 'gstaff', true, now())`);
    expect((await q(`SELECT count(*)::int AS n FROM yosched_dir.logins WHERE id = 'ulate'`)).rows[0].n).toBe(0);
  });
});

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) return n === "__tests__" || n === "generated" ? [] : files(p);
    return /\.(ts|tsx)$/.test(n) && !/\.test\.tsx?$/.test(n) && !/\.generated\.ts$/.test(n) ? [p] : [];
  });
}

/** The argument text of each `.user.<find…>(` call (balanced parentheses). */
function userFinds(text: string): string[] {
  const out: string[] = [];
  const re = /\.user\.(findUnique|findUniqueOrThrow|findFirst|findFirstOrThrow|findMany)\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let depth = 1, i = m.index + m[0].length;
    for (; i < text.length && depth; i++) depth += text[i] === "(" ? 1 : text[i] === ")" ? -1 : 0;
    out.push(text.slice(m.index, i));
  }
  return out;
}

describe("source rules", () => {
  const SRC = path.join(ROOT, "src");
  const all = files(SRC).map((f) => ({ f: path.relative(SRC, f), text: readFileSync(f, "utf8") }));
  const CRED = /\b(email|passwordHash|totpSecret|totpEnabled|failedAttempts|lockedUntil|mustChangePassword)\s*:/;

  it("no code reads sign-in details from a schedule's users table through Prisma (they come from the login)", () => {
    const hits = all.flatMap((x) => userFinds(x.text).filter((c) => CRED.test(c)).map(() => x.f));
    expect(hits).toEqual([]);
  });

  it("no code writes the old copies any more", () => {
    expect(all.filter((x) => /rebuildCredentialMirror|reconcileSecurityForDeploy|yosched\.mirror/.test(x.text)).map((x) => x.f)).toEqual([]);
  });

  it("deploy.sh and the deploy tool no longer run or offer reconcile-security", () => {
    expect(readFileSync(path.join(ROOT, "deploy.sh"), "utf8")).not.toMatch(/reconcile-security/);
    expect(readFileSync(path.join(ROOT, "prisma/deploy-schedules.ts"), "utf8")).not.toMatch(/reconcile-security|reconcileSecurity/);
  });
});
