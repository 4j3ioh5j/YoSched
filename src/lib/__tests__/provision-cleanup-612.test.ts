import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Client } from "pg";
import { startTestPg, type TestPg } from "./pg-harness";
import { dropFailedProvisioning, cleanupAbandonedProvisioning, PROVISION_LOCK_SQL } from "@/lib/directory/provision";

// Card #612 S3b: removing what a failed or abandoned provisioning run left, on a REAL Postgres (a private
// embedded server; never the live database). Only a provisioning row's own s_<id> schema may ever go.

const COMPANY = "cmain0000000000000000000";
let pg: TestPg;
let c: Client;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const schemaExists = async (s: string) => (await q(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [s])).rowCount === 1;
const rowExists = async (id: string) => (await q(`SELECT 1 FROM yosched_dir.schedules WHERE id = $1`, [id])).rowCount === 1;

async function makeRun(id: string, opts: { status?: string; schemaName?: string; schema?: boolean } = {}) {
  const schemaName = opts.schemaName ?? `s_${id}`;
  await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ($1, $2, $3, $3, $4, $5, now())`,
    [id, COMPANY, id, schemaName, opts.status ?? "provisioning"]);
  if (opts.schema !== false) await q(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"; CREATE TABLE IF NOT EXISTS "${schemaName}".marker (x int)`);
}

beforeAll(async () => {
  pg = await startTestPg(["public", "s_cother0000000000000000000"]);
  c = pg.newClient();
  await c.connect();
}, 180_000);
afterAll(async () => { await c?.end().catch(() => {}); await pg?.stop(); }, 60_000);

describe("card #612 S3b: removing a failed provisioning run", () => {
  it("drops the run's own schema and deletes its row", async () => {
    await makeRun("cfail0000000000000000000a");
    expect(await dropFailedProvisioning(c, "cfail0000000000000000000a")).toBe(true);
    expect(await schemaExists("s_cfail0000000000000000000a")).toBe(false);
    expect(await rowExists("cfail0000000000000000000a")).toBe(false);
  });

  it("deletes the row when the schema was never made", async () => {
    await makeRun("cfail0000000000000000000b", { schema: false });
    expect(await dropFailedProvisioning(c, "cfail0000000000000000000b")).toBe(true);
    expect(await rowExists("cfail0000000000000000000b")).toBe(false);
  });

  it("never touches a ready schedule", async () => {
    await makeRun("cready000000000000000000a", { status: "ready" });
    expect(await dropFailedProvisioning(c, "cready000000000000000000a")).toBe(false);
    expect(await schemaExists("s_cready000000000000000000a")).toBe(true);
    expect(await rowExists("cready000000000000000000a")).toBe(true);
  });

  it("never drops a schema that isn't s_<the row's id> (another schedule's); the directory refuses public outright", async () => {
    await q(`CREATE SCHEMA s_cvictim00000000000000000; CREATE TABLE s_cvictim00000000000000000.marker (x int)`);
    for (const [id, schemaName] of [["cbad00000000000000000000b", "s_cother0000000000000000000"], ["cbad00000000000000000000c", "s_cvictim00000000000000000"]]) {
      await makeRun(id, { schemaName, schema: false });
      expect(await dropFailedProvisioning(c, id)).toBe(false);
      expect(await rowExists(id)).toBe(true);
      expect(await schemaExists(schemaName)).toBe(true);
      await q(`DELETE FROM yosched_dir.schedules WHERE id = $1`, [id]);
    }
    await expect(makeRun("cbad00000000000000000000a", { schemaName: "public", schema: false })).rejects.toThrow();
    expect(await schemaExists("public")).toBe(true);
    expect(await schemaExists("yosched_dir")).toBe(true);
  });

  it("an unknown id changes nothing", async () => {
    expect(await dropFailedProvisioning(c, "cnone00000000000000000000")).toBe(false);
  });
});

describe("card #612 S3b: cleanup at startup", () => {
  it("does nothing while a live run holds the provisioning lock", async () => {
    await makeRun("clive000000000000000000aa");
    const live = pg.newClient();
    await live.connect();
    try {
      await live.query(`SELECT pg_advisory_lock(${PROVISION_LOCK_SQL})`);
      expect(await cleanupAbandonedProvisioning(c)).toBe(0);
      expect(await rowExists("clive000000000000000000aa")).toBe(true);
      expect(await schemaExists("s_clive000000000000000000aa")).toBe(true);
    } finally { await live.end(); }
  });

  it("removes every abandoned run once no process holds the lock, and releases the lock", async () => {
    await makeRun("cdead000000000000000000aa");
    await makeRun("cready000000000000000000b", { status: "ready" });
    expect(await cleanupAbandonedProvisioning(c)).toBe(2);
    for (const id of ["clive000000000000000000aa", "cdead000000000000000000aa"]) {
      expect(await rowExists(id)).toBe(false);
      expect(await schemaExists(`s_${id}`)).toBe(false);
    }
    expect(await rowExists("cready000000000000000000b")).toBe(true);
    const other = pg.newClient();
    await other.connect();
    try { expect((await other.query(`SELECT pg_try_advisory_lock(${PROVISION_LOCK_SQL}) ok`)).rows[0].ok).toBe(true); } finally { await other.end(); }
  });
});

describe("card #612 S3b: the server start", () => {
  it("removes a run a stopped server left, and never throws", async () => {
    const { cleanupAbandonedOnStartup } = await import("@/lib/directory/provision");
    await makeRun("cstart00000000000000000aa");
    expect(await cleanupAbandonedOnStartup()).toBe(1);
    expect(await rowExists("cstart00000000000000000aa")).toBe(false);
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgresql://nobody:x@127.0.0.1:1/none";
    try { expect(await cleanupAbandonedOnStartup()).toBe(0); } finally { process.env.DATABASE_URL = saved; }
  });
});
