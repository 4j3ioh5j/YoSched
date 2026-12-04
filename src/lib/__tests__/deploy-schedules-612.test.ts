import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";
import type { Db } from "@/lib/backup/engine";
import { readySchemasForDeploy, otherSchemas, reconcileSecurityForDeploy, DeployRefusedError } from "@/lib/deploy/schedules-deploy";

// Card #612 S3a (B11): the deploy's directory steps, on a REAL Postgres (a private embedded
// server; never the live database), and their place in deploy.sh.

const ROOT = path.resolve(__dirname, "../../..");
const SB = "sbbbbbbbbbbbbbbbbbbbbbbbb";
let pg: TestPg;
const db = (): Db => ({
  query: async <T,>(sql: string, ...p: unknown[]) => (await pg.admin.query(sql, p)).rows as T[],
  exec: async (sql: string, ...p: unknown[]) => (await pg.admin.query(sql, p)).rowCount ?? 0,
});
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);

beforeAll(async () => { pg = await startTestPg(["public", "s_b"]); }, 180_000);
afterAll(async () => { await pg?.stop(); }, 60_000);

describe("card #612 S3a: deploy checks the schedules", () => {
  it("exactly one ready schedule passes; public needs no extra migrate", async () => {
    expect(await readySchemasForDeploy(db())).toEqual(["public"]);
    expect(otherSchemas(["public"])).toEqual([]);
    expect(otherSchemas(["public", "s_b"])).toEqual(["s_b"]);
  });
  it("a second ready schedule refuses the deploy; a provisioning one doesn't count", async () => {
    await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ($1, 'cmain0000000000000000000', 'b', 'B', 's_b', 'provisioning', now())`, [SB]);
    expect(await readySchemasForDeploy(db())).toEqual(["public"]);
    await q(`UPDATE yosched_dir.schedules SET status = 'ready' WHERE id = $1`, [SB]);
    await expect(readySchemasForDeploy(db())).rejects.toBeInstanceOf(DeployRefusedError);
    await q(`DELETE FROM yosched_dir.schedules WHERE id = $1`, [SB]);
  });
  it("no ready schedule refuses the deploy", async () => {
    await q(`UPDATE yosched_dir.schedules SET status = 'archived'`);
    await expect(readySchemasForDeploy(db())).rejects.toBeInstanceOf(DeployRefusedError);
    await q(`UPDATE yosched_dir.schedules SET status = 'ready'`);
  });
});

describe("card #612 S3a: deploy reconciles the server security settings", () => {
  const set = async (server: [boolean, number], copy: [boolean, number]) => q(`SET session_replication_role = replica;
    DELETE FROM public.scheduling_preferences;
    INSERT INTO public.scheduling_preferences (id, "requireTotp", "deviceTrustDays") VALUES ('default', ${copy[0]}, ${copy[1]});
    UPDATE yosched_dir.server_settings SET "requireTotp" = ${server[0]}, "deviceTrustDays" = ${server[1]};
    SET session_replication_role = origin;`);
  const both = async () => ({
    dir: (await q(`SELECT "requireTotp", "deviceTrustDays" FROM yosched_dir.server_settings`)).rows[0],
    copy: (await q(`SELECT "requireTotp", "deviceTrustDays" FROM public.scheduling_preferences`)).rows[0],
  });
  it("the old build changed the first schedule's copy after the directory copied it: the stricter wins, both agree", async () => {
    await set([false, 30], [true, 10]);
    await reconcileSecurityForDeploy(db());
    expect(await both()).toEqual({ dir: { requireTotp: true, deviceTrustDays: 10 }, copy: { requireTotp: true, deviceTrustDays: 10 } });
  });
  it("a weaker copy never weakens the server; the copy is put back; running it again changes nothing", async () => {
    await set([true, 7], [false, 90]);
    await reconcileSecurityForDeploy(db());
    await reconcileSecurityForDeploy(db());
    expect(await both()).toEqual({ dir: { requireTotp: true, deviceTrustDays: 7 }, copy: { requireTotp: true, deviceTrustDays: 7 } });
  });
});

describe("card #612 S3a: deploy.sh order", () => {
  const sh = readFileSync(path.join(ROOT, "deploy.sh"), "utf8");
  const at = (s: string) => { const i = sh.indexOf(s); expect(i, s).toBeGreaterThan(-1); return i; };
  it("check after the directory migration and before the build; the rest after the schedule migration and before the restart", () => {
    const dirMigrate = at("npx prisma migrate deploy --config prisma.dir.config.ts");
    const check1 = at("pnpm run deploy:schedules check");
    const build = at("pnpm build");
    const migrate = sh.indexOf("npx prisma migrate deploy\n");
    const others = at("pnpm run deploy:schedules migrate-others");
    const check2 = sh.indexOf("pnpm run deploy:schedules check", check1 + 1);
    const reconcile = at("pnpm run deploy:schedules reconcile-security");
    const restart = at("sudo -n systemctl restart yosched-app");
    expect(dirMigrate).toBeLessThan(check1);
    expect(check1).toBeLessThan(build);
    expect(build).toBeLessThan(migrate);
    expect(migrate).toBeLessThan(others);
    expect(others).toBeLessThan(check2);
    expect(check2).toBeLessThan(reconcile);
    expect(reconcile).toBeLessThan(restart);
    expect(sh).toMatch(/^set -euo pipefail$/m); // a refusal stops the deploy
  });
  it("the package script exists", () => {
    expect(JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts["deploy:schedules"]).toBe("tsx prisma/deploy-schedules.ts");
  });
});
