import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compareSync } from "bcryptjs";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #762 (in card #753 slice C): since slice B no trigger turns a users row's credentials into a login,
// so the seed's bootstrap administrator must be made in the directory, with a users row linked to it in the
// first schedule's CURRENT storage. The seed and the one-off scripts reach the schedule through the
// directory (prisma/schedule-url.ts), never bare public. The real seed script runs, on a private embedded
// Postgres (never the live database), with a private HOME.

const ROOT = path.resolve(__dirname, "../../..");
const MAIN = "smain0000000000000000000";
const MAIN_S = `s_${MAIN}`;
let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const PASSWORD = "seed-762-" + Math.random().toString(36).slice(2) + "-long";

function seed(extra: Record<string, string> = {}): string {
  const home = mkdtempSync(path.join(tmpdir(), "yosched-seed762-"));
  return execFileSync("npx", ["tsx", "prisma/seed.ts"], {
    cwd: ROOT, encoding: "utf8", timeout: 240_000,
    env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: home, DATABASE_URL: pg.url, SEED_ADMIN_EMAIL: "user-1@example.com", SEED_ADMIN_PASSWORD: PASSWORD, ...extra } as unknown as NodeJS.ProcessEnv,
  });
}
async function reset() {
  await q(`SET session_replication_role = replica`);
  for (const s of ["public", MAIN_S]) await q(`DELETE FROM "${s}".users`);
  await q(`DELETE FROM yosched_dir.logins`);
  await q(`SET session_replication_role = origin`);
}

beforeAll(async () => {
  pg = await startTestPg(["public", MAIN_S]);
}, 180_000);
afterAll(async () => { await pg?.stop(); }, 60_000);

describe("card #762: the seed's bootstrap administrator is a directory login", () => {
  for (const where of [MAIN_S, "public"]) {
    it(`makes a usable server administrator and links it from the first schedule's storage (${where})`, async () => {
      await reset();
      await q(`UPDATE yosched_dir.schedules SET "schemaName" = $2 WHERE id = $1`, [MAIN, where]);
      const out = seed();
      expect(out).toMatch(/Created bootstrap admin/);
      const logins = (await q(`SELECT id, email, "passwordHash", "isServerAdmin" FROM yosched_dir.logins`)).rows;
      expect(logins).toHaveLength(1);
      expect(logins[0]).toMatchObject({ email: "user-1@example.com", isServerAdmin: true });
      expect(compareSync(PASSWORD, logins[0].passwordHash)).toBe(true);
      const other = where === "public" ? MAIN_S : "public";
      const linked = (await q(`SELECT u."loginId", g.name AS "group", u.email, u."passwordHash" FROM "${where}".users u JOIN "${where}".groups g ON g.id = u."groupId"`)).rows;
      expect(linked).toEqual([{ loginId: logins[0].id, group: "Admin", email: null, passwordHash: null }]);
      expect((await q(`SELECT count(*)::int n FROM "${other}".users`)).rows[0].n).toBe(0);
      // Sign-in: the login may sign in (the same check the app's sign-in runs).
      const { loginMaySignIn } = await import("@/lib/directory/logins");
      expect(await loginMaySignIn(logins[0].id)).toBe(true);
      // A second run counts the usable server administrator and makes nobody.
      expect(seed()).toMatch(/Skipping bootstrap admin/);
      expect((await q(`SELECT count(*)::int n FROM yosched_dir.logins`)).rows[0].n).toBe(1);
    }, 600_000);
  }

  it("a schedule that isn't ready is refused: the scripts reach no table at all", async () => {
    await reset();
    await q(`UPDATE yosched_dir.schedules SET "schemaName" = $2, status = 'archived' WHERE id = $1`, [MAIN, MAIN_S]);
    // The seed upserts the groups first: any table it reached would show a newer updatedAt.
    const groups = async () => (await q(`SELECT (SELECT max("updatedAt") FROM public.groups)::text AS p, (SELECT max("updatedAt") FROM "${MAIN_S}".groups)::text AS m`)).rows[0];
    const before = await groups();
    try {
      expect(() => seed()).toThrow();
      expect((await q(`SELECT count(*)::int n FROM yosched_dir.logins`)).rows[0].n).toBe(0);
      expect(await groups()).toEqual(before);
    } finally {
      await q(`UPDATE yosched_dir.schedules SET status = 'ready' WHERE id = $1`, [MAIN]);
    }
  }, 300_000);

  it("no seed or one-off script opens a connection on bare DATABASE_URL (only the deploy tools do)", () => {
    const allowed = new Set(["deploy-schedules.ts", "backfill-manual-permission.ts", "schedule-url.ts"]);
    const bare: string[] = [];
    for (const f of readdirSync(path.join(ROOT, "prisma")).filter((n) => n.endsWith(".ts"))) {
      const src = readFileSync(path.join(ROOT, "prisma", f), "utf8");
      if (/connectionString:\s*process\.env\.DATABASE_URL/.test(src) && !allowed.has(f)) bare.push(f);
      if (/^(seed|backfill-staff-logins)/.test(f)) { expect(src, f).toMatch(/schedulePool\(/); expect(src, f).toMatch(/scheduleAdapter\(pool\)/); expect(src, f).not.toMatch(/new PrismaPg\(/); }
    }
    expect(bare).toEqual([]);
  });
});
