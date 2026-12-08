import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { Client } from "pg";

// Card #613 slice 4 (review #5458): the first install, on an EMPTY database (a private embedded PostgreSQL, never the
// live one), with the real migration history and the real commands of scripts/server-update.sh in its order. The
// other embedded-database tests build their tables from the current schema, so they never replayed the history;
// this one does, and it failed (P3018 in 20261106050000) before the first-install step existed.

const ROOT = path.resolve(__dirname, "../../..");
const BIN = (n: string) => path.join(ROOT, "node_modules/.bin", n);
const T = 300_000;
const UPDATE_SCRIPT = readFileSync(path.join(ROOT, "scripts/server-update.sh"), "utf8");

let pg: EmbeddedPostgres;
let port = 0;
let home = "";
const url = (db: string) => `postgresql://fresh:fresh@127.0.0.1:${port}/${db}`;

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => { const a = s.address(); s.close(() => resolve(typeof a === "object" && a ? a.port : 0)); });
  });
}

/** One of the update script's commands, as it runs it, against database `db`; a private HOME and backup folder. */
function run(db: string, cmd: string, args: string[], extra: Record<string, string> = {}): { code: number; out: string } {
  const r = spawnSync(BIN(cmd), args, {
    cwd: ROOT, encoding: "utf8", timeout: 240_000,
    env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"),
      DATABASE_URL: url(db), YOSCHED_BACKUP_DIR: path.join(home, "backups"), ...extra },
  });
  return { code: r.status ?? -1, out: `${r.stdout}\n${r.stderr}` };
}
const step = {
  dirMigrate: (db: string) => run(db, "prisma", ["migrate", "deploy", "--config", "prisma.dir.config.ts"]),
  firstInstall: (db: string) => run(db, "tsx", ["prisma/deploy-schedules.ts", "first-install"]),
  check: (db: string) => run(db, "tsx", ["prisma/deploy-schedules.ts", "check"]),
  migrate: (db: string) => run(db, "prisma", ["migrate", "deploy"]),
  others: (db: string) => run(db, "tsx", ["prisma/deploy-schedules.ts", "migrate-others"]),
  moveFirst: (db: string) => run(db, "tsx", ["prisma/deploy-schedules.ts", "move-first"]),
  storage: (db: string) => run(db, "tsx", ["prisma/deploy-schedules.ts", "first-storage"]),
};
function ok(r: { code: number; out: string }): string {
  if (r.code !== 0) throw new Error(`exit ${r.code}:\n${r.out.slice(-3000)}`);
  return r.out;
}
async function sql<T = Record<string, unknown>>(db: string, text: string, p: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: url(db) });
  await c.connect();
  try { return (await c.query(text, p)).rows as T[]; } finally { await c.end(); }
}
const publicTables = async (db: string) =>
  (await sql<{ n: number }>(db, `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'`))[0].n;

beforeAll(async () => {
  home = mkdtempSync(path.join(tmpdir(), "ys-fresh-install-613s4-"));
  port = await freePort();
  pg = new EmbeddedPostgres({ databaseDir: path.join(home, "pg"), port, user: "fresh", password: "fresh", persistent: false,
    onLog: () => {}, onError: () => {}, initdbFlags: ["--no-sync"] });
  await pg.initialise(); // spelling-ok: embedded-postgres names its method this way
  await pg.start();
  for (const db of ["a", "b", "c", "d"]) await pg.createDatabase(db);
}, T);
afterAll(async () => { await pg?.stop(); });

describe("card #613 s4: a new server's first install, on an empty database", () => {
  it("the update script runs the first-install step after the directory's migrations, before the checks and the build", () => {
    const s = UPDATE_SCRIPT;
    const at = (m: string) => s.indexOf(m);
    expect(at(`echo "--- first install (a new, empty database only)"`)).toBeGreaterThan(at(`echo "--- prisma migrate (directory)"`));
    expect(at(`pnpm run deploy:schedules first-install ||`)).toBeGreaterThan(at(`echo "--- first install (a new, empty database only)"`));
    expect(at(`pnpm run deploy:schedules first-install ||`)).toBeLessThan(at(`echo "--- check schedules"`));
  });

  it("the real migration history fails on an empty database without the step (the reason it exists)", async () => {
    ok(step.dirMigrate("c"));
    const r = step.migrate("c");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("20261106050000_equity_factors_shift_type_id");
  }, T);

  it("every database step of a first install, then the first Server Admin; a second update changes nothing", async () => {
    ok(step.dirMigrate("a"));
    expect(ok(step.firstInstall("a"))).toMatch(/the first schedule's tables were made from \d+ migrations/);
    ok(step.check("a"));
    expect(ok(step.migrate("a"))).toMatch(/No pending migrations to apply/);
    ok(step.others("a"));
    ok(step.check("a"));
    // No sample data: the built-in fairness factors only, no shift types, no shift factors.
    const factors = await sql<{ factorType: string }>("a", `SELECT "factorType" FROM public.equity_factors ORDER BY "sortOrder"`);
    expect(factors.map((f) => f.factorType)).toEqual(["desirability", "holiday"]);
    expect((await sql<{ n: number }>("a", `SELECT count(*)::int AS n FROM public.shift_types`))[0].n).toBe(0);
    // Prisma sees the same history, by its own checksums.
    const applied = await sql<{ n: number }>("a", `SELECT count(*)::int AS n FROM public."_prisma_migrations" WHERE finished_at IS NOT NULL`);
    expect(applied[0].n).toBeGreaterThan(100);
    // The supervised job's database step: the first schedule moves to its own area.
    ok(step.moveFirst("a"));
    expect(ok(step.storage("a"))).toMatch(/^first-storage=moved$/m);
    ok(step.others("a"));
    // The first Server Admin.
    const made = run("a", "tsx", ["scripts/first-admin.ts", "--", "user-1@example.com", "First Admin"]);
    expect(ok(made)).toContain("Made the first Server Admin: user-1@example.com");
    expect(made.out).not.toContain("fresh:fresh");
    const logins = await sql<{ isServerAdmin: boolean; mustChangePassword: boolean }>("a",
      `SELECT "isServerAdmin", "mustChangePassword" FROM yosched_dir.logins`);
    expect(logins).toEqual([{ isServerAdmin: true, mustChangePassword: true }]);
    // The next update: every database step again, nothing to do.
    ok(step.dirMigrate("a"));
    expect(ok(step.firstInstall("a"))).toContain("not a new database");
    ok(step.check("a"));
    ok(step.migrate("a"));
    ok(step.others("a"));
    expect(ok(step.moveFirst("a"))).toContain("already in its own storage area");
  }, T);

  it("a first install that stopped midway is started over; a database with tables of its own is left alone", async () => {
    ok(step.dirMigrate("b"));
    const dirObjects = async () => (await sql<{ n: number }>("b",
      `SELECT (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'yosched_dir')
            + (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'yosched_dir')
            + (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'yosched_dir') AS n`))[0].n;
    const before = await dirObjects();
    // As a stopped run leaves it: the marker, and part of the history.
    const { FIRST_INSTALL_MARKER } = await import("@/lib/deploy/first-install");
    await sql("b", `CREATE TABLE public."${FIRST_INSTALL_MARKER}" ("startedAt" TIMESTAMPTZ NOT NULL DEFAULT now())`);
    await sql("b", `CREATE TABLE public.shift_types (id TEXT PRIMARY KEY)`);
    expect(ok(step.firstInstall("b"))).toContain("started over");
    expect(await dirObjects()).toBe(before);
    expect((await sql<{ n: number }>("b", `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public' AND tablename = $1`,
      [FIRST_INSTALL_MARKER]))[0].n).toBe(0);
    expect(ok(step.migrate("b"))).toMatch(/No pending migrations to apply/);
    // Anything else in public is an existing server's: nothing touched.
    await sql("b", `CREATE TABLE public.someone_elses (id INT)`);
    const tables = await publicTables("b");
    expect(ok(step.firstInstall("b"))).toContain("not a new database");
    expect(await publicTables("b")).toBe(tables);
  }, T);

  it("a restart that is itself stopped between emptying public and marking it leaves the marker, and the next run finishes (review #5470)", async () => {
    ok(step.dirMigrate("d"));
    const { FIRST_INSTALL_MARKER, firstInstall } = await import("@/lib/deploy/first-install");
    const { loadMigrationsFromDisk } = await import("@/lib/directory/schedule-migrate");
    const migrations = loadMigrationsFromDisk(path.join(ROOT, "prisma", "migrations"));
    await sql("d", `CREATE TABLE public."${FIRST_INSTALL_MARKER}" ("startedAt" TIMESTAMPTZ NOT NULL DEFAULT now())`);
    await sql("d", `CREATE TABLE public.shift_types (id TEXT PRIMARY KEY)`);
    // The restart dies right after it emptied public (a killed process, a lost connection).
    const c = new Client({ connectionString: url("d") });
    await c.connect();
    const dying = new Proxy(c, {
      get(target, prop, recv) {
        if (prop !== "query") return Reflect.get(target, prop, recv);
        return (text: unknown, ...rest: unknown[]) => {
          if (typeof text === "string" && /^\s*CREATE SCHEMA/i.test(text)) return Promise.reject(new Error("killed"));
          return (target.query as (...a: unknown[]) => unknown).call(target, text, ...rest);
        };
      },
    });
    await expect(firstInstall(dying as Client, migrations)).rejects.toThrow("killed");
    await c.end();
    const left = await sql<{ relname: string }>("d",
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' ORDER BY 1`);
    expect(left.map((r) => r.relname)).toEqual(expect.arrayContaining([FIRST_INSTALL_MARKER]));
    expect(ok(step.firstInstall("d"))).toContain("started over");
    expect(ok(step.migrate("d"))).toMatch(/No pending migrations to apply/);
    // A public that is gone altogether (nothing of anyone's in it) is made again.
    await sql("d", `DROP SCHEMA public CASCADE`);
    expect(ok(step.firstInstall("d"))).toMatch(/the first schedule's tables were made from \d+ migrations/);
    expect(ok(step.migrate("d"))).toMatch(/No pending migrations to apply/);
  }, T);

  it("the guide's database password is URL-safe (hex), and the settings file names it inside DATABASE_URL", () => {
    const guide = readFileSync(path.join(ROOT, "docs/SERVER-INSTALL.md"), "utf8");
    expect(guide).toContain("openssl rand -hex 24");
    expect(guide).not.toContain("openssl rand -base64 24");
  });
});
