import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";
import type { Db } from "@/lib/backup/engine";
import { reconcileServerSettingsAfterScheduleRestore, SERVER_SETTINGS_MIGRATION } from "@/lib/backup/server-settings-restore";

// Card #612 S3a (C3, R3): after a schedule restore, a file made before the settings moved can only
// make the server STRICTER; a newer file leaves them alone. Card #753 slice B: the first schedule's
// old columns are no longer rewritten (nothing reads them). On a REAL Postgres (a private embedded server; never the live database).

let pg: TestPg;
const db = (): Db => ({
  query: async <T,>(sql: string, ...p: unknown[]) => (await pg.admin.query(sql, p)).rows as T[],
  exec: async (sql: string, ...p: unknown[]) => (await pg.admin.query(sql, p)).rowCount ?? 0,
});
const settings = async () => (await pg.admin.query(`SELECT "requireTotp", "deviceTrustDays" FROM yosched_dir."server_settings"`)).rows[0];
const copy = async () => (await pg.admin.query(`SELECT "requireTotp", "deviceTrustDays" FROM public."scheduling_preferences"`)).rows[0];

beforeAll(async () => { pg = await startTestPg(["public"]); }, 180_000);
afterAll(async () => { await pg?.stop(); }, 60_000);

/** The state a restore leaves: the file's values in the first schedule's columns (triggers were paused). */
async function restored(server: { r: boolean; d: number }, file: { r: boolean; d: number }) {
  await pg.admin.query(`SET session_replication_role = replica;
    DELETE FROM public."scheduling_preferences";
    INSERT INTO public."scheduling_preferences" ("id", "requireTotp", "deviceTrustDays") VALUES ('default', ${file.r}, ${file.d});
    UPDATE yosched_dir."server_settings" SET "requireTotp" = ${server.r}, "deviceTrustDays" = ${server.d};
    SET session_replication_role = origin;`);
  return { tables: { scheduling_preferences: [{ id: "default", requireTotp: file.r, deviceTrustDays: file.d }] } };
}
const legacy = ["20261101000000_something"];
const current = [...legacy, SERVER_SETTINGS_MIGRATION];

describe("card #612 S3a: server settings after a schedule restore", () => {
  it("a legacy file that is stricter makes the server stricter; the file's columns stay as restored", async () => {
    const p = await restored({ r: false, d: 30 }, { r: true, d: 7 });
    await reconcileServerSettingsAfterScheduleRestore(db(), { ...p, migrations: legacy });
    expect(await settings()).toEqual({ requireTotp: true, deviceTrustDays: 7 });
    expect(await copy()).toEqual({ requireTotp: true, deviceTrustDays: 7 });
  });
  it("a legacy file that is weaker changes nothing on the server; card #753: the copy is no longer rewritten", async () => {
    const p = await restored({ r: true, d: 7 }, { r: false, d: 90 });
    await reconcileServerSettingsAfterScheduleRestore(db(), { ...p, migrations: legacy });
    expect(await settings()).toEqual({ requireTotp: true, deviceTrustDays: 7 });
    expect(await copy()).toEqual({ requireTotp: false, deviceTrustDays: 90 });
  });
  it("mixed: each setting takes its stricter value", async () => {
    const p = await restored({ r: true, d: 30 }, { r: false, d: 3 });
    await reconcileServerSettingsAfterScheduleRestore(db(), { ...p, migrations: legacy });
    expect(await settings()).toEqual({ requireTotp: true, deviceTrustDays: 3 });
  });
  it("a newer file never changes the server's settings, even a stricter one; card #753: the copy is left as restored", async () => {
    const p = await restored({ r: false, d: 30 }, { r: true, d: 2 });
    await reconcileServerSettingsAfterScheduleRestore(db(), { ...p, migrations: current });
    expect(await settings()).toEqual({ requireTotp: false, deviceTrustDays: 30 });
    expect(await copy()).toEqual({ requireTotp: true, deviceTrustDays: 2 });
  });
  it("the schedule restore runs it inside its transaction, after the rows are back", () => {
    const src = readFileSync(path.resolve(__dirname, "../backup/service.ts"), "utf8");
    const restore = src.slice(src.indexOf("export async function restoreBackup"), src.indexOf("async function pruneSafetyFiles"));
    expect(restore).toMatch(/replaceAll\([\s\S]*\);\s*[\s\S]*await reconcileServerSettingsAfterScheduleRestore\(db, payload\)[\s\S]*\}, TX\)/);
  });
});
