import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "@/lib/backup/engine";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #1095 (owner, 2026-12-28): the retired connector tables and settings are dropped. On a REAL Postgres (a private
// embedded server; never the live one): the drop, a backup made before it restoring after it, and the rollback SQL.

const ROOT = join(__dirname, "../../..");
const sqlOf = (p: string) => readFileSync(join(ROOT, "prisma", p), "utf8");
const NAME = "20270109000000_drop_connector_1095";
const dropSql = sqlOf(`migrations/${NAME}/migration.sql`);
const rollbackSql = sqlOf("rollback/20270109000000_restore_connector_1095.sql");
const originalSql = ["20270102000000_connector_keys_1029", "20270103000000_connector_files_1029", "20270105000000_connector_get_1029"].map((m) => sqlOf(`migrations/${m}/migration.sql`));

let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const db: Db = {
  query: async <T,>(sql: string, ...p: unknown[]) => (await q(sql, p)).rows as T[],
  exec: async (sql: string, ...p: unknown[]) => (await q(sql, p)).rowCount ?? 0,
};

/** Everything of the connector in a schema: columns, constraints and indexes, without the schema's own name. */
async function shape(s: string) {
  const strip = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll(`${s}.`, ""));
  const cols = (await q(`SELECT table_name, column_name, data_type, character_maximum_length, datetime_precision, is_nullable, column_default FROM information_schema.columns
    WHERE table_schema = $1 AND (table_name LIKE 'connector%' OR column_name LIKE 'connector%') ORDER BY 1, 2`, [s])).rows;
  const cons = (await q(`SELECT c.conname, pg_get_constraintdef(c.oid) AS def FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid WHERE r.relnamespace = $1::regnamespace AND r.relname LIKE 'connector%' ORDER BY 1`, [s])).rows;
  const idx = (await q(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename LIKE 'connector%' ORDER BY 1`, [s])).rows;
  return strip({ cols, cons, idx });
}
const NONE = { cols: [], cons: [], idx: [] };
const ledger = async (s: string) => (await q(`SELECT migration_name AS m FROM ${s}._prisma_migrations WHERE migration_name = $1`, [NAME])).rows.length;

describe("card #1095: dropping the connector tables and settings (real Postgres)", () => {
  beforeAll(async () => {
    // public: the first schedule. s_kept: deleted but kept. s_ref: the shape the original migrations made.
    pg = await startTestPg(["public", "s_kept", "s_ref"]);
    const add = (id: string, status: string, extra: string) => q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt", "deletedAt", "erasedAt")
      SELECT $1, "companyId", $1, $1, 's_' || $1, $2, now(), now(), ${extra} FROM yosched_dir.schedules WHERE "schemaName" = 'public'`, [id, status]);
    await add("kept", "ready", "NULL");
    await add("gone", "erased", "now()"); // an erased schedule: its row stays, its schema is gone
    for (const sql of originalSql) await pg.inSchema("s_ref", sql);
    // The harness records only the build's newest migration; this one is in every live schedule's ledger too.
    for (const s of ["public", "s_kept"]) {
      await q(`INSERT INTO ${s}._prisma_migrations (id, checksum, migration_name, finished_at, applied_steps_count) VALUES ('drop1095', 'x', $1, now(), 1)`, [NAME]);
    }
  }, 240_000);

  afterAll(async () => { await pg?.stop(); }, 180_000);

  it("the rollback SQL gives every schedule the original shape back (a deleted one too, an erased one skipped), and runs twice", async () => {
    const original = await shape("s_ref");
    expect(original.cols.filter((c: { table_name: string }) => c.table_name === "merge_settings")).toHaveLength(5);
    expect(await shape("public")).toEqual(NONE); // built from this schema.prisma
    expect(await ledger("public")).toBe(1);
    for (let run = 0; run < 2; run++) {
      await q(rollbackSql);
      for (const s of ["public", "s_kept"]) {
        expect(await shape(s), `${s} run ${run}`).toEqual(original);
        expect(await ledger(s), s).toBe(0);
      }
    }
    expect((await q(`SELECT to_regnamespace('s_gone') AS n`)).rows[0].n).toBeNull();
  }, 60_000);

  it("a backup made before the drop restores after it, its other settings kept; the drop itself keeps them and runs twice", async () => {
    const { readCatalog, appliedMigrations, buildPayload, replaceAll } = await import("@/lib/backup/engine");
    const { validatePayload } = await import("@/lib/backup/tables");
    const codec = { reveal: (s: string) => s, protect: (s: string) => s };
    const restore = async (p: Awaited<ReturnType<typeof buildPayload>>) => {
      const catalog = await readCatalog(db);
      validatePayload(p, catalog, await appliedMigrations(db));
      await q("BEGIN");
      try { await replaceAll(db, catalog, p, codec, async () => {}); await q("COMMIT"); } catch (e) { await q("ROLLBACK"); throw e; }
    };
    const settings = async () => (await q(`SELECT * FROM public.merge_settings`)).rows[0];
    await q(`INSERT INTO public.merge_settings (id, "historyDays", "nameSeparators", "connectorEnabled", "connectorKeyDays", "updatedAt") VALUES ('default', 77, ',/', true, 30, now())`);
    await q(`INSERT INTO public.merge_files (id, name, "updatedAt") VALUES ('mf', 'Shared', now())`);
    await q(`INSERT INTO public.merge_exports (id, "fileId", "rangeStart", "rangeEnd", layout, "fileName") VALUES ('e1', 'mf', '2027-01-04', '2027-01-05', 'original', 'Rota.xlsx')`);

    // The tables are dropped first: 0.768.0 left them out of its backups, this build no longer lists them.
    for (const t of ["connector_writes", "connector_files", "connector_keys", "connector_audit"]) await q(`DROP TABLE public.${t}`);
    const old = await buildPayload(db, await readCatalog(db), await appliedMigrations(db), codec, { appVersion: "0.768.0", createdAt: "2026-12-28T00:00:00Z" });
    expect(old.tables.merge_settings[0]).toMatchObject({ connectorEnabled: true, connectorKeyDays: 30 });

    // While the database still has the columns, a restore puts them back like any other.
    await q(`UPDATE public.merge_settings SET "connectorKeyDays" = 1`);
    await restore(old);
    expect(await settings()).toMatchObject({ connectorEnabled: true, connectorKeyDays: 30, historyDays: 77 });

    for (let run = 0; run < 2; run++) {
      for (const s of ["public", "s_kept"]) { await pg.inSchema(s, dropSql); expect(await shape(s), s).toEqual(NONE); }
      expect(await settings()).toMatchObject({ historyDays: 77, nameSeparators: ",/" });
      expect((await q(`SELECT id FROM public.merge_exports`)).rows).toEqual([{ id: "e1" }]);
    }

    await q(`UPDATE public.merge_settings SET "historyDays" = 5`);
    const before = structuredClone(old);
    await restore(old);
    expect(old).toEqual(before); // the file's contents are never changed
    expect(await settings()).toMatchObject({ historyDays: 77, nameSeparators: ",/" });
    expect((await q(`SELECT id FROM public.merge_exports`)).rows).toEqual([{ id: "e1" }]);
  }, 60_000);
});
