import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #612 S3a (r2 item 4, r3 R2): the server's security settings live in the directory
// (yosched_dir.server_settings). The first schedule's two old columns stay equal to it for one
// release, both ways, on a REAL Postgres (a private embedded server; never the live database).

const ROOT = path.resolve(__dirname, "../../..");
const DIR_MIGRATION = readFileSync(path.join(ROOT, "prisma/dir/migrations/20261205000000_server_settings_612/migration.sql"), "utf8");

let pg: TestPg;
const one = async <T,>(sql: string, p: unknown[] = []) => (await pg.admin.query(sql, p)).rows[0] as T;
const settings = () => one<{ requireTotp: boolean; deviceTrustDays: number }>(`SELECT "requireTotp", "deviceTrustDays" FROM yosched_dir."server_settings"`);
const publicPrefs = () => one<{ requireTotp: boolean; deviceTrustDays: number }>(`SELECT "requireTotp", "deviceTrustDays" FROM public."scheduling_preferences" WHERE "id" = 'default'`);

beforeAll(async () => {
  pg = await startTestPg(["public", "s_b"]);
}, 180_000);
afterAll(async () => { await pg?.stop(); }, 60_000);

async function reset(v: { requireTotp: boolean; deviceTrustDays: number }) {
  await pg.admin.query(`SET session_replication_role = replica;
    DELETE FROM public."scheduling_preferences"; DELETE FROM s_b."scheduling_preferences";
    INSERT INTO public."scheduling_preferences" ("id", "requireTotp", "deviceTrustDays") VALUES ('default', $1, $2);
    INSERT INTO s_b."scheduling_preferences" ("id", "requireTotp", "deviceTrustDays") VALUES ('default', false, 30);
    UPDATE yosched_dir."server_settings" SET "requireTotp" = $1, "deviceTrustDays" = $2;
    SET session_replication_role = origin;`.replace(/\$1/g, String(v.requireTotp)).replace(/\$2/g, String(v.deviceTrustDays)));
}

describe("card #612 S3a: server security settings in the directory", () => {
  it("the migration copies the first schedule's values", async () => {
    await pg.admin.query(`SET session_replication_role = replica;
      DELETE FROM public."scheduling_preferences";
      INSERT INTO public."scheduling_preferences" ("id", "requireTotp", "deviceTrustDays") VALUES ('default', true, 7);
      SET session_replication_role = origin;
      DROP TABLE yosched_dir."server_settings" CASCADE;
      DROP FUNCTION yosched_dir.mirror_server_settings() CASCADE;
      SET search_path = yosched_dir;`);
    await pg.admin.query(DIR_MIGRATION);
    await pg.admin.query(`SET search_path = public`);
    expect(await settings()).toEqual({ requireTotp: true, deviceTrustDays: 7 });
  });

  it("saving the directory row updates the first schedule's copy (a rollback keeps the policy)", async () => {
    await reset({ requireTotp: false, deviceTrustDays: 30 });
    await pg.admin.query(`UPDATE yosched_dir."server_settings" SET "requireTotp" = true, "deviceTrustDays" = 14`);
    expect(await publicPrefs()).toEqual({ requireTotp: true, deviceTrustDays: 14 });
    expect((await one<{ requireTotp: boolean }>(`SELECT "requireTotp" FROM s_b."scheduling_preferences"`)).requireTotp).toBe(false);
  });

  it("an old build's UPDATE of the first schedule's columns reaches the directory", async () => {
    await reset({ requireTotp: false, deviceTrustDays: 30 });
    await pg.admin.query(`UPDATE public."scheduling_preferences" SET "requireTotp" = true WHERE "id" = 'default'`);
    expect(await settings()).toEqual({ requireTotp: true, deviceTrustDays: 30 });
    await pg.admin.query(`UPDATE public."scheduling_preferences" SET "deviceTrustDays" = 5 WHERE "id" = 'default'`);
    expect(await settings()).toEqual({ requireTotp: true, deviceTrustDays: 5 });
  });

  it("an update of OTHER columns, or of another schedule, leaves the directory alone", async () => {
    await reset({ requireTotp: true, deviceTrustDays: 10 });
    await pg.admin.query(`UPDATE yosched_dir."server_settings" SET "updatedAt" = '2020-01-01'`);
    await pg.admin.query(`UPDATE public."scheduling_preferences" SET "timeZone" = 'UTC' WHERE "id" = 'default'`);
    await pg.admin.query(`UPDATE s_b."scheduling_preferences" SET "requireTotp" = false, "deviceTrustDays" = 365`);
    expect(await settings()).toEqual({ requireTotp: true, deviceTrustDays: 10 });
    expect((await one<{ u: string }>(`SELECT "updatedAt"::date::text AS u FROM yosched_dir."server_settings"`)).u).toBe("2020-01-01");
  });

  it("an upsert that CREATES the first schedule's row takes the directory's values, and leaves the directory alone", async () => {
    await reset({ requireTotp: true, deviceTrustDays: 3 });
    await pg.admin.query(`DELETE FROM public."scheduling_preferences"`);
    await pg.admin.query(`INSERT INTO public."scheduling_preferences" ("id") VALUES ('default') ON CONFLICT ("id") DO NOTHING`);
    expect(await publicPrefs()).toEqual({ requireTotp: true, deviceTrustDays: 3 });
    expect(await settings()).toEqual({ requireTotp: true, deviceTrustDays: 3 });
  });

  it("the directory row stays one row with a sane trust period", async () => {
    await expect(pg.admin.query(`INSERT INTO yosched_dir."server_settings" ("id") VALUES ('other')`)).rejects.toThrow();
    await expect(pg.admin.query(`UPDATE yosched_dir."server_settings" SET "deviceTrustDays" = 0`)).rejects.toThrow();
  });
});
