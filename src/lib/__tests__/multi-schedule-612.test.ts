import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import EmbeddedPostgres from "embedded-postgres";

// Card #612 slice 1: several schedules in one database, each in its own Postgres schema, on a
// REAL Postgres (a private embedded server in a temp folder; never the live database).
//   A = the first schedule (schema public, seeded by the directory migration)
//   B = a second schedule (schema s_b)

const ROOT = path.resolve(__dirname, "../../..");
const A = { id: "smain0000000000000000000", schemaName: "public" };
const B = { id: "sbbbbbbbbbbbbbbbbbbbbbbbb", schemaName: "s_b" };
const C = { id: "scccccccccccccccccccccccc", schemaName: "s_c" }; // never migrated

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => { const a = srv.address(); srv.close(() => resolve(typeof a === "object" && a ? a.port : 0)); });
  });
}

let pg: EmbeddedPostgres;
let dataDir: string;
let savedUrl: string | undefined;
type Mods = {
  prisma: typeof import("@/lib/prisma");
  ctx: typeof import("@/lib/schedule-context");
  gate: typeof import("@/lib/write-gate");
  dir: typeof import("@/lib/directory/schedules");
  dirClient: typeof import("@/lib/directory/client");
  lock: typeof import("@/lib/advisory-lock");
};
let m: Mods;
let admin: import("pg").Client;

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), "yosched-612-"));
  const port = await freePort();
  pg = new EmbeddedPostgres({ databaseDir: dataDir, port, user: "t612", password: "t612", persistent: false, onLog: () => {}, onError: () => {} });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase("ys");
  savedUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = `postgresql://t612:t612@127.0.0.1:${port}/ys`;

  // The schedules' tables, from the current Prisma schema (no database needed to print it).
  const env = { ...process.env };
  delete env.DATABASE_URL;
  const tablesSql = execFileSync("npx", ["prisma", "migrate", "diff", "--from-empty", "--to-schema", "prisma/schema.prisma", "--script"], { cwd: ROOT, env, encoding: "utf8" })
    .replace(/^CREATE SCHEMA IF NOT EXISTS "public";$/m, "");
  // Every directory migration, in order (card #719: the schedule list reads the deleted flags).
  const dirDir = path.join(ROOT, "prisma/dir/migrations");
  const dirSql = readdirSync(dirDir).filter((d) => /^\d{14}_/.test(d)).sort()
    .map((d) => readFileSync(path.join(dirDir, d, "migration.sql"), "utf8")).join(";\n");
  const { REQUIRED_MIGRATION } = await import("@/lib/schema-version");

  admin = pg.getPgClient("ys");
  await admin.connect();
  await admin.query(`CREATE SCHEMA yosched_dir; SET search_path = yosched_dir;`);
  await admin.query(dirSql);
  for (const s of ["public", "s_b", "s_c"]) {
    await admin.query(`CREATE SCHEMA IF NOT EXISTS ${s}; SET search_path = ${s};`);
    await admin.query(tablesSql);
    await admin.query(`CREATE TABLE "_prisma_migrations" ("id" text PRIMARY KEY, "checksum" text NOT NULL, "finished_at" timestamptz, "migration_name" text NOT NULL, "logs" text, "rolled_back_at" timestamptz, "started_at" timestamptz NOT NULL DEFAULT now(), "applied_steps_count" int NOT NULL DEFAULT 0)`);
    if (s !== "s_c") await admin.query(`INSERT INTO "_prisma_migrations" ("id","checksum","finished_at","migration_name") VALUES ('m1','x',now(),$1)`, [REQUIRED_MIGRATION]);
  }
  await admin.query(`SET search_path = public`);

  m = {
    prisma: await import("@/lib/prisma"),
    ctx: await import("@/lib/schedule-context"),
    gate: await import("@/lib/write-gate"),
    dir: await import("@/lib/directory/schedules"),
    dirClient: await import("@/lib/directory/client"),
    lock: await import("@/lib/advisory-lock"),
  };
  m.dir.setScheduleLoaderForTests(null); // the real directory
  m.ctx.setDefaultScheduleForTests(null); // S3a: no address → no schedule
}, 120_000);

afterAll(async () => {
  await m?.prisma.disconnectAll();
  await m?.dirClient.closeDirPrisma();
  m?.dir.setScheduleLoaderForTests(async () => [{ id: A.id, companyId: "cmain0000000000000000000", companySlug: "main", slug: "main", name: "Main", schemaName: "public", status: "ready" }]);
  m?.ctx.setDefaultScheduleForTests({ id: A.id, schemaName: "public" });
  await admin?.end();
  await pg?.stop();
  if (savedUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedUrl;
  rmSync(dataDir, { recursive: true, force: true });
}, 60_000);

async function addSchedule(ref: { id: string; schemaName: string }, status = "ready"): Promise<void> {
  await admin.query(
    `INSERT INTO yosched_dir.schedules ("id","companyId","slug","name","schemaName","status","updatedAt") VALUES ($1,'cmain0000000000000000000',$2,$2,$3,$4,now())
     ON CONFLICT ("id") DO UPDATE SET "status" = EXCLUDED."status"`, [ref.id, ref.schemaName.replace("_", "-"), ref.schemaName, status]);
  await m.dir.listSchedules({ fresh: true });
}
async function removeSchedule(id: string): Promise<void> {
  await admin.query(`DELETE FROM yosched_dir.schedules WHERE "id" = $1`, [id]);
  await m.dir.listSchedules({ fresh: true });
}

const inA = <T>(fn: () => Promise<T>) => m.ctx.runInSchedule(A, fn);
const inB = <T>(fn: () => Promise<T>) => m.ctx.runInSchedule(B, fn);

describe("card #612: one schedule, as today", () => {
  it("S3a: even with only the first schedule, work outside any request and any schedule is refused", async () => {
    await expect(m.prisma.prisma.$queryRawUnsafe(`SELECT 1`)).rejects.toBeInstanceOf(m.ctx.NoScheduleError);
    const [row] = await inA(() => m.prisma.prisma.$queryRawUnsafe<{ s: string }[]>(`SELECT current_schema() AS s`));
    expect(row.s).toBe("public");
  });
});

describe("card #612: two schedules", () => {
  beforeAll(async () => { await addSchedule(B); });

  it("no context and two ready schedules: refused, never a guess", async () => {
    await expect(m.prisma.prisma.staff.count()).rejects.toBeInstanceOf(m.ctx.NoScheduleError);
    await expect(m.prisma.prisma.$queryRawUnsafe(`SELECT 1`)).rejects.toBeInstanceOf(m.ctx.NoScheduleError);
  });

  it("a gated route with no schedule answers 404, not a guess", async () => {
    const res = await m.gate.gated(async () => new Response("ran"))();
    expect(res.status).toBe(404);
  });

  it("rows written in A are invisible in B, to Prisma and to raw SQL", async () => {
    await inA(() => m.gate.writeGate.shared(async () => {
      await m.prisma.prisma.authState.create({ data: { id: "a-only", epoch: "e" } });
    }));
    expect(await inA(() => m.prisma.prisma.authState.count({ where: { id: "a-only" } }))).toBe(1);
    expect(await inB(() => m.prisma.prisma.authState.count({ where: { id: "a-only" } }))).toBe(0);
    const raw = await inB(() => m.prisma.prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "auth_state" WHERE "id" = 'a-only'`));
    expect(raw[0].n).toBe(0);
    const inTx = await inB(() => m.prisma.prisma.$transaction(async (tx) => tx.$queryRawUnsafe<{ s: string }[]>(`SELECT current_schema() AS s`)));
    expect(inTx[0].s).toBe("s_b");
  });

  it("concurrent transactions in A and B each stay in their own schema", async () => {
    const run = (ref: typeof A, n: number) => m.ctx.runInSchedule(ref, () => m.prisma.prisma.$transaction(async (tx) => {
      const seen: string[] = [];
      for (let i = 0; i < n; i++) {
        const [r] = await tx.$queryRawUnsafe<{ s: string }[]>(`SELECT current_schema() AS s, pg_sleep(0.005)::text AS z`);
        seen.push(r.s);
      }
      return seen;
    }));
    const results = await Promise.all([run(A, 6), run(B, 6), run(A, 6), run(B, 6)]);
    expect(results[0].every((s) => s === "public")).toBe(true);
    expect(results[1].every((s) => s === "s_b")).toBe(true);
    expect(results[2].every((s) => s === "public")).toBe(true);
    expect(results[3].every((s) => s === "s_b")).toBe(true);
  });

  it("work never switches schedule mid-way", () => {
    expect(() => inA(() => inB(async () => 1))).toThrow(/refused to switch/);
  });

  it("A's backup (exclusive gate) does not hold up B's requests", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    const backupA = inA(() => m.gate.writeGate.exclusive(async () => { entered(); await held; }));
    await inside;
    const t0 = Date.now();
    const rB = await inB(() => m.gate.writeGate.shared(async () => m.prisma.prisma.staff.count()));
    expect(typeof rB).toBe("number");
    expect(Date.now() - t0).toBeLessThan(2_000);
    release();
    await backupA;
  });

  it("S3a fence (T6): a REAL restore of A waits for B's in-flight request; B's next request waits for it", async () => {
    // The restore is handed a file it refuses, but only after it holds the fence: the check runs
    // inside its transaction. So when it settles shows when it held the fence.
    const svc = await import("@/lib/backup/service");
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    const reqB = inB(() => m.gate.writeGate.shared(async () => { entered(); await held; return "b1"; }));
    await inside;
    const order: string[] = [];
    const log: string[] = [];
    m.gate.setGateLogForTests(log);
    const restore = inA(() => svc.restoreBackup(Buffer.alloc(0), "", "replace", null, { kind: "schedule", tables: {} }))
      .then(() => order.push("restore:ok"), () => order.push("restore"));
    await new Promise((r) => setTimeout(r, 300));
    expect(order, "the restore of A waits for B's request (fe346e6 did not)").toEqual([]);
    const reqB2 = inB(() => m.gate.writeGate.shared(async () => { order.push("b2"); return "b2"; }));
    await new Promise((r) => setTimeout(r, 100));
    expect(order).toEqual([]);
    release();
    await Promise.all([reqB, restore, reqB2]);
    m.gate.setGateLogForTests(null);
    expect(order.sort()).toEqual(["b2", "restore"]);
    // The real restore took the fence (directory exclusive, then A and B by id) before B's next request got in.
    const byId = [A.id, B.id].sort();
    expect(log).toEqual([`${m.gate.DIRECTORY_GATE}:exclusive`, `${byId[0]}:exclusive`, `${byId[1]}:exclusive`, `${m.gate.DIRECTORY_GATE}:shared`, `${B.id}:shared`]);
  }, 60_000);

  it("S3a fence (T6): a schedule backup (the automatic backup's exclusive path) waits while a restore fence is held", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    const fence = m.gate.withRestoreFence(async () => { entered(); await held; });
    await inside;
    const order: string[] = [];
    const backupB = inB(() => m.gate.writeGate.exclusive(async () => { order.push("backup-b"); }));
    await new Promise((r) => setTimeout(r, 100));
    expect(order).toEqual([]);
    release();
    await Promise.all([fence, backupB]);
    expect(order).toEqual(["backup-b"]);
    // The automatic backup takes exactly this path.
    expect(readFileSync(path.join(ROOT, "src/lib/backup/auto-service.ts"), "utf8")).toMatch(/exclusive: \(fn\) => writeGate\.exclusive\(fn\)/);
  });

  it("holding A's gate does not license a write to B", async () => {
    const write = () => m.prisma.prisma.authState.create({ data: { id: "b-x", epoch: "e" } });
    // A's gate held, B's write attempted: the context refuses to switch, and B's own gate is not held.
    await expect(inA(() => m.gate.writeGate.shared(() => write()))).resolves.toBeTruthy(); // lands in A (its own schedule)
    const { gateFor, GateMissingError } = m.gate;
    // A's own gate held (no schedule context yet), then a write that runs in B.
    await expect(gateFor(A.id).shared(() => inB(() => m.prisma.prisma.authState.create({ data: { id: "b-y", epoch: "e" } }))))
      .rejects.toBeInstanceOf(GateMissingError);
    expect(await inB(() => m.prisma.prisma.authState.count({ where: { id: { in: ["b-x", "b-y"] } } }))).toBe(0);
  });

  it("the same lock in A and in B do not wait on each other; the same lock in one schedule does", async () => {
    const holdLock = (ref: typeof A, ms: number) => m.ctx.runInSchedule(ref, () => m.gate.writeGate.shared(() => m.prisma.prisma.$transaction(async (tx) => {
      await m.lock.advisoryXactLock(tx, "test-ns", "k");
      await tx.$queryRawUnsafe(`SELECT pg_sleep(${ms / 1000})::text AS z`);
    })));
    let t0 = Date.now();
    await Promise.all([holdLock(A, 400), holdLock(B, 400)]);
    const across = Date.now() - t0;
    t0 = Date.now();
    await Promise.all([holdLock(A, 400), holdLock(A, 400)]);
    const within = Date.now() - t0;
    expect(across).toBeLessThan(750);
    expect(within).toBeGreaterThanOrEqual(780);
  });

  it("a schedule whose database lacks this build's newest migration is refused (503), not half-served", async () => {
    await addSchedule(C);
    await expect(m.ctx.runInSchedule(C, () => m.prisma.prisma.staff.count())).rejects.toBeInstanceOf(m.ctx.ScheduleUnavailableError);
    const res = await m.ctx.runInSchedule(C, () => m.gate.gated(async () => { await m.prisma.prisma.staff.count(); return new Response("ran"); })());
    expect(res.status).toBe(503);
    await removeSchedule(C.id);
  });

  it("a schedule that is not ready can't be entered by id", async () => {
    await addSchedule(C, "provisioning");
    await expect(m.ctx.runInScheduleId(C.id, async () => 1)).rejects.toBeInstanceOf(m.ctx.ScheduleUnavailableError);
    await removeSchedule(C.id);
  });

  it("each schedule has its own backup folder; the first keeps today's", async () => {
    const { scheduleBackupDir, backupRoot } = await import("@/lib/backup/service");
    expect(scheduleBackupDir(A)).toBe(backupRoot());
    expect(scheduleBackupDir(B)).toBe(path.join(backupRoot(), "schedules", B.id));
  });
});

describe("pool cap (review #3911 follow-up)", () => {
  it("with every pool busy, one more schedule still gets a working pool (a busy pool is never closed, nor the new one)", async () => {
    const { MAX_OPEN_SCHEDULES } = m.prisma;
    const refs = Array.from({ length: MAX_OPEN_SCHEDULES + 1 }, (_, i) => ({ id: `scap${String(i).padStart(21, "0")}`, schemaName: "public" }));
    const busy = refs.slice(0, MAX_OPEN_SCHEDULES).map((r) =>
      m.ctx.runInSchedule(r, () => m.prisma.prisma.$queryRawUnsafe<{ z: string }[]>(`SELECT pg_sleep(0.4)::text AS z`)));
    await new Promise((res) => setTimeout(res, 100)); // every pool now holds a running query
    const extra = await m.ctx.runInSchedule(refs[MAX_OPEN_SCHEDULES], () => m.prisma.prisma.$queryRawUnsafe<{ ok: number }[]>(`SELECT 1 AS ok`));
    expect(extra).toEqual([{ ok: 1 }]);
    expect((await Promise.allSettled(busy)).every((r) => r.status === "fulfilled")).toBe(true);
  });
});
