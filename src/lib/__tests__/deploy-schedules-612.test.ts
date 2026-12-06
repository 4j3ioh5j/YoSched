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
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

describe("card #612 S3a: deploy checks the schedules", () => {
  it("exactly one ready schedule passes; public needs no extra migrate", async () => {
    expect(await readySchemasForDeploy(db())).toEqual(["public"]);
    expect(otherSchemas(["public"])).toEqual([]);
    expect(otherSchemas(["public", "s_b"])).toEqual(["s_b"]);
  });
  it("card #612 S3b: several ready schedules deploy, the first schedule first; a provisioning one doesn't count", async () => {
    await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ($1, 'cmain0000000000000000000', 'b', 'B', 's_b', 'provisioning', now())`, [SB]);
    expect(await readySchemasForDeploy(db())).toEqual(["public"]);
    await q(`UPDATE yosched_dir.schedules SET status = 'ready' WHERE id = $1`, [SB]);
    expect(await readySchemasForDeploy(db())).toEqual(["public", "s_b"]);
    expect(otherSchemas(await readySchemasForDeploy(db()))).toEqual(["s_b"]);
    await q(`DELETE FROM yosched_dir.schedules WHERE id = $1`, [SB]);
  });
  it("card #612 S3b: a deploy without the first schedule ready refuses", async () => {
    await q(`UPDATE yosched_dir.schedules SET status = 'archived' WHERE "schemaName" = 'public'`);
    await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ($1, 'cmain0000000000000000000', 'b', 'B', 's_b', 'ready', now())`, [SB]);
    await expect(readySchemasForDeploy(db())).rejects.toBeInstanceOf(DeployRefusedError);
    await q(`DELETE FROM yosched_dir.schedules WHERE id = $1`, [SB]);
    await q(`UPDATE yosched_dir.schedules SET status = 'ready' WHERE "schemaName" = 'public'`);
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

describe("card #612 S3b: the deploy's pass over the other schedules", () => {
  it("waits for a schedule being made (the provisioning lock), then migrates and grants the manual to each other ready schedule", async () => {
    const { migrateOthersForDeploy } = await import("@/lib/deploy/schedules-deploy");
    const { PROVISION_LOCK_SQL } = await import("@/lib/directory/provision");
    await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ($1, 'cmain0000000000000000000', 'b', 'B', 's_b', 'ready', now())`, [SB]);
    await q(`INSERT INTO s_b.groups (id, name, permissions, "updatedAt") VALUES ('g1', 'Admin', '{}', now()), ('g2', 'Staff', '{}', now())`);
    const holder = pg.newClient();
    await holder.connect();
    const c = pg.newClient();
    await c.connect();
    const migrated: string[] = [];
    try {
      await holder.query(`SELECT pg_advisory_lock(${PROVISION_LOCK_SQL})`);
      await expect(migrateOthersForDeploy(c, (s) => { migrated.push(s); }, "300ms")).rejects.toThrow(/lock timeout/i);
      expect(migrated).toEqual([]);
      await holder.query(`SELECT pg_advisory_unlock(${PROVISION_LOCK_SQL})`);
      await migrateOthersForDeploy(c, (s) => { migrated.push(s); }, "300ms");
      expect(migrated).toEqual(["s_b"]);
      expect((await q(`SELECT name, permissions FROM s_b.groups ORDER BY name`)).rows).toEqual([
        { name: "Admin", permissions: ["manual:view"] }, { name: "Staff", permissions: [] }]);
      expect((await holder.query(`SELECT pg_try_advisory_lock(${PROVISION_LOCK_SQL}) ok`)).rows[0].ok).toBe(true); // released
    } finally {
      await holder.end(); await c.end();
      await q(`DELETE FROM yosched_dir.schedules WHERE id = $1`, [SB]);
      await q(`DELETE FROM s_b.groups`);
    }
  });
});

describe("card #612 S3b: deploy.sh runs the pass again after the restart, and fails without it", () => {
  it("has a second migrate-others after the restart that aborts the deploy when it fails", () => {
    const sh = readFileSync(path.join(ROOT, "deploy.sh"), "utf8");
    const restart = sh.search(/systemctl[^\n]*restart/);
    expect(restart).toBeGreaterThan(0);
    const after = sh.slice(restart);
    expect(after).toMatch(/pnpm run deploy:schedules migrate-others \|\| \{[^}]*deploy incomplete[^}]*exit 1; \}/);
  });
});

// Card #719 slice 2b: an erased schedule is never deployed, and an erase waits for a deploy's pass over the
// other schedules (the provisioning lock), so the deploy never runs `prisma migrate deploy` on a schema the
// erase dropped (which would make it again, empty).
describe("card #719 2b: erase and the deploy", () => {
  it("the erase waits for the deploy's provisioning lock; the deploy migrates the schema it listed; then it is dropped for good", async () => {
    const { PROVISION_LOCK_SQL } = await import("@/lib/directory/provision");
    const { eraseSchedule } = await import("@/lib/directory/erase");
    const { getDirEpoch } = await import("@/lib/directory/logins");
    const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
    setScheduleLoaderForTests(null);
    await q(`INSERT INTO public.groups (id, name, permissions, "updatedAt") VALUES ('gA', 'Admin', ARRAY['users:edit'], now()) ON CONFLICT DO NOTHING`);
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES ('ladmin', 'user-1@example.com', 'Admin', true, now()) ON CONFLICT DO NOTHING`);
    await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES ('uA', 'Admin', 'gA', 'ladmin', true, now()) ON CONFLICT DO NOTHING`);
    await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "deletedAt", "updatedAt") VALUES ($1, 'cmain0000000000000000000', 'b', 'B', 's_b', 'ready', now(), now())`, [SB]);
    await q(`ALTER SCHEMA s_b RENAME TO "s_${SB}"`);
    await q(`UPDATE yosched_dir.schedules SET "schemaName" = $2 WHERE id = $1`, [SB, `s_${SB}`]);
    const deploy = pg.newClient();
    await deploy.connect();
    try {
      // The deploy's pass: the lock, then the list (the deleted schedule is still ready underneath).
      await deploy.query(`SELECT pg_advisory_lock(${PROVISION_LOCK_SQL})`);
      const listed = otherSchemas(await readySchemasForDeploy(db()));
      expect(listed).toEqual([`s_${SB}`]);
      const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = 'ladmin'`)).rows[0].sessionVersion as number;
      let done = false;
      const erasing = eraseSchedule({ loginId: "ladmin", sv, ep: await getDirEpoch() }, { scheduleId: SB, confirmName: "B" }).then(() => { done = true; });
      await new Promise((r) => setTimeout(r, 400));
      expect(done).toBe(false); // waiting for the deploy
      expect((await q(`SELECT to_regnamespace($1) IS NOT NULL AS t`, [`s_${SB}`])).rows[0].t).toBe(true);
      // What \`prisma migrate deploy ?schema=\` does first on each listed schema.
      for (const schema of listed) await deploy.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      await deploy.query(`SELECT pg_advisory_unlock(${PROVISION_LOCK_SQL})`);
      await erasing;
      expect((await q(`SELECT to_regnamespace($1) IS NULL AS gone`, [`s_${SB}`])).rows[0].gone).toBe(true);
      expect((await q(`SELECT status FROM yosched_dir.schedules WHERE id = $1`, [SB])).rows[0].status).toBe("erased");
      expect(await readySchemasForDeploy(db())).toEqual(["public"]);
    } finally {
      await deploy.end();
    }
  }, 60_000);
});
