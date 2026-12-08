import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";
import type { Db } from "../backup/engine";
import { buildDirectoryPayload, validateDirectoryPayload, dirMigrations, restoreDirectoryFirstRun, restoreCompanyAdmins, type DirectoryPayload } from "../backup/directory";
import { replaceDirectory } from "../backup/directory-restore";
import { BackupFileError } from "../backup/format";

// Card #612 S4: the logins backup carries the company administrators (format 4). A restore makes
// them exactly the file's for the companies this server has (the rest skipped and counted); an
// older file leaves them alone, except a role whose login the restore removed (the deferred
// trigger drops it at commit). Real migrations, real triggers, a private Postgres.

let db: TestPg;
const q = (sql: string, params: unknown[] = []) => db.admin.query(sql, params);

/** Card #753: the claims a session holds (replaceDirectory rechecks them under its locks). */
async function claims(loginId: string) {
  await q(`INSERT INTO yosched_dir.auth_state ("id", "epoch", "updatedAt") VALUES ('default', 'test-epoch', now()) ON CONFLICT ("id") DO NOTHING`);
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [loginId])).rows[0]?.sessionVersion as number | undefined;
  const ep = (await q(`SELECT "epoch" FROM yosched_dir.auth_state WHERE id = 'default'`)).rows[0]?.epoch as string | undefined;
  return { loginId, sv, ep };
}
const asDb = (): Db => ({
  query: async <T,>(sql: string, ...params: unknown[]) => (await db.admin.query(sql, params)).rows as T[],
  exec: async (sql: string, ...params: unknown[]) => (await db.admin.query(sql, params)).rowCount ?? 0,
});
const codec = { reveal: (s: string) => s.replace(/^enc:/, ""), protect: (s: string) => `enc:${s}` };
const meta = { appVersion: "t", createdAt: "2026-12-04T00:00:00Z" };
const MAIN = "cmain0000000000000000000";
const B = "cbbbbbbbbbbbbbbbbbbbbbbbb";
const GONE = "cgone0000000000000000000";
let mainSlug: string;

// Card #683: a new backup is format 5 (format 4 plus names and addresses). These tests are about the
// company administrators, which format 5 carries the same way; format 4 files still restore.
async function file(): Promise<DirectoryPayload> {
  const d = asDb();
  const p = structuredClone(await buildDirectoryPayload(d, await dirMigrations(d), codec, meta));
  expect(p.format).toBe(11); // card #796 (card #613 slice 2: 10 adds the other servers): 9 adds the company backup part; card #753: 8 adds the server part; card #719 2b: 7 adds the tombstones; card #719: 6 adds the deleted flags
  p.format = 4; delete p.server; delete p.companyBackup; delete p.otherServers; delete p.companyMoves; // card #796
  delete p.directory;
  return p;
}
async function replace(p: DirectoryPayload) {
  let safety: DirectoryPayload | null = null;
  const gatedIds = new Set((await q(`SELECT id FROM yosched_dir.schedules WHERE status = 'ready'`)).rows.map((r) => r.id as string));
  await q("BEGIN");
  try {
    const r = await replaceDirectory(asDb(), p, codec, {
      gatedIds, actor: await claims("uadmin"), meta,
      writeSafety: async (s) => { safety = structuredClone(s); return "pre-restore-test.yosched-backup"; },
    });
    await q("COMMIT");
    return { r, safety: safety as unknown as DirectoryPayload };
  } catch (e) {
    await q("ROLLBACK").catch(() => {});
    throw e;
  }
}
const roles = async () => (await q(`SELECT "companyId", "loginId" FROM yosched_dir.company_admins ORDER BY 1, 2`)).rows.map((r) => `${r.companyId}/${r.loginId}`);
const setRoles = async (pairs: [string, string][]) => {
  await q(`DELETE FROM yosched_dir.company_admins`);
  for (const [c, l] of pairs) await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, $2)`, [c, l]);
};

beforeAll(async () => {
  db = await startTestPg(["public"], ["public"], async (admin) => {
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Administrators', ARRAY['users:view','users:edit'], 3, now())`);
    await admin.query(`INSERT INTO users (id, email, name, "passwordHash", "groupId", "isActive", "updatedAt") VALUES ('uadmin', 'user-1@example.com', 'Admin', 'hash-a', 'gadmin', true, now())`);
  });
  await q(`SET search_path = public`);
  mainSlug = (await q(`SELECT slug FROM yosched_dir.companies WHERE id = $1`, [MAIN])).rows[0].slug;
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, "updatedAt") VALUES ($1, 'bee', 'Bee', now())`, [B]);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "updatedAt") VALUES
    ('lca', 'user-2@example.com', 'Company Admin A', now()), ('lcb', 'user-3@example.com', 'Company Admin B', now())`);
  await setRoles([[MAIN, "lca"], [B, "lcb"]]);
}, 180_000);
afterAll(async () => { await db?.stop(); }, 60_000);

describe("card #612 S4: the logins backup carries the company administrators (format 4)", () => {
  it("a new backup is format 4 with every company administrator and the company's address", async () => {
    const p = await file();
    expect(p.format).toBe(4);
    expect(p.companyAdmins).toEqual([
      { companyId: B, companySlug: "bee", loginId: "lcb" },
      { companyId: MAIN, companySlug: mainSlug, loginId: "lca" },
    ].sort((a, b) => (a.companyId < b.companyId ? -1 : 1)));
  });

  it("the build before this slice (0.671.1 validator, verbatim) refuses a format-4 file: a rollback fails closed", async () => {
    const old = await import("./fixtures/directory-validator-fe346e6");
    const applied = await dirMigrations(asDb());
    const p = await file();
    expect(() => old.validateDirectoryPayload(p, applied)).toThrow(BackupFileError);
  });

  it("is refused without the list, with a login it doesn't carry, a repeated pair or a damaged entry; format 3 may not carry it", async () => {
    const applied = await dirMigrations(asDb());
    const p = await file();
    expect(() => validateDirectoryPayload(structuredClone(p), applied)).not.toThrow();
    const bad = (f: (x: DirectoryPayload & Record<string, unknown>) => void) => () => { const x = structuredClone(p) as DirectoryPayload & Record<string, unknown>; f(x); validateDirectoryPayload(x, applied); };
    expect(bad((x) => { delete x.companyAdmins; })).toThrow(/company administrators are missing/);
    expect(bad((x) => { x.companyAdmins = "all" as never; })).toThrow(/company administrators are missing/);
    expect(bad((x) => { x.companyAdmins = [{ companyId: B, companySlug: "bee", loginId: "nobody" }]; })).toThrow(/whose login it doesn't have/);
    expect(bad((x) => { x.companyAdmins = [x.companyAdmins![0], { ...x.companyAdmins![0] }]; })).toThrow(/repeats a company administrator/);
    expect(bad((x) => { x.companyAdmins = [{ companyId: B, loginId: "lcb" } as never]; })).toThrow(/damaged/);
    expect(bad((x) => { x.companyAdmins = [{ ...x.companyAdmins![0], extra: 1 } as never]; })).toThrow(/damaged/);
    expect(bad((x) => { x.companyAdmins = [null as never]; })).toThrow(/damaged/);
    expect(bad((x) => { x.format = 3; delete x.server; delete x.companyBackup; delete x.otherServers; delete x.companyMoves; })).toThrow(BackupFileError);
  });

  it("a restore makes them exactly the file's; a company this server doesn't have is skipped and counted; the safety copy puts them back", async () => {
    await setRoles([[MAIN, "lca"], [B, "lcb"]]);
    const p = await file();
    p.companyAdmins = [
      { companyId: MAIN, companySlug: mainSlug, loginId: "lcb" },
      { companyId: B, companySlug: "bee", loginId: "lca" },
      { companyId: GONE, companySlug: "gone", loginId: "lca" },
    ];
    const { r, safety } = await replace(p);
    expect(r.skippedCompanyAdmins).toBe(1);
    expect(await roles()).toEqual([`${B}/lca`, `${MAIN}/lcb`].sort());
    expect(safety.format).toBe(11); // card #796 (card #613 slice 2: 10 adds the other servers): 9 adds the company backup part; card #753: 8 adds the server part
    expect(safety.companyAdmins?.map((a) => `${a.companyId}/${a.loginId}`).sort()).toEqual([`${MAIN}/lca`, `${B}/lcb`].sort());
    const back = await replace(safety);
    expect(back.r.skippedCompanyAdmins).toBe(0);
    expect(await roles()).toEqual([`${MAIN}/lca`, `${B}/lcb`].sort());
  });

  it("an empty list in a format-4 file removes every company administrator", async () => {
    await setRoles([[MAIN, "lca"], [B, "lcb"]]);
    const p = await file();
    p.companyAdmins = [];
    await replace(p);
    expect(await roles()).toEqual([]);
    await setRoles([[MAIN, "lca"], [B, "lcb"]]);
  });

  it("a format-3 file leaves the roles alone; a role whose login the file doesn't have goes with the login (at commit)", async () => {
    await setRoles([[MAIN, "lca"], [B, "lcb"]]);
    const p = await file();
    p.format = 3; delete p.server; delete p.companyBackup; delete p.otherServers; delete p.companyMoves;
    delete p.companyAdmins;
    await replace(structuredClone(p));
    expect(await roles()).toEqual([`${MAIN}/lca`, `${B}/lcb`].sort());
    // The same file without login lcb: the login goes, and its role with it.
    p.tables.logins = p.tables.logins.filter((l) => l.id !== "lcb");
    p.counts.logins = p.tables.logins.length;
    p.links = (p.links ?? []).filter((l) => l.loginId !== "lcb");
    p.counts.links = p.links.length;
    await replace(p);
    expect(await roles()).toEqual([`${MAIN}/lca`]);
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "updatedAt") VALUES ('lcb', 'user-3@example.com', 'Company Admin B', now())`);
    await setRoles([[MAIN, "lca"], [B, "lcb"]]);
  });

  it("restoreCompanyAdmins does nothing for a format-3 file, and counts the skipped ones for format 4", async () => {
    await setRoles([[MAIN, "lca"]]);
    const p = await file();
    const p3 = structuredClone(p); p3.format = 3; delete p3.server; delete p3.companyBackup; delete p3.companyAdmins;
    await q("BEGIN");
    try {
      expect(await restoreCompanyAdmins(asDb(), p3)).toEqual({ skipped: 0 });
      expect(await roles()).toEqual([`${MAIN}/lca`]);
      p.companyAdmins = [{ companyId: GONE, companySlug: "gone", loginId: "lca" }, { companyId: B, companySlug: "bee", loginId: "lca" }];
      expect(await restoreCompanyAdmins(asDb(), p)).toEqual({ skipped: 1 });
      expect(await roles()).toEqual([`${B}/lca`]);
    } finally { await q("ROLLBACK"); }
    await setRoles([[MAIN, "lca"], [B, "lcb"]]);
  });

  it("first run: a format-4 file restored on an empty directory brings the company administrators back", async () => {
    await setRoles([[MAIN, "lca"], [B, "lcb"]]);
    const p = await file();
    await q("BEGIN");
    try {
      // An empty directory, in this transaction only (rolled back below).
      await q(`SET LOCAL session_replication_role = replica`);
      await q(`UPDATE public.users SET "loginId" = NULL; DELETE FROM yosched_dir.company_admins; DELETE FROM yosched_dir.logins`);
      await q(`SET LOCAL session_replication_role = origin`);
      await restoreDirectoryFirstRun(asDb(), p, codec);
      expect(await roles()).toEqual([`${MAIN}/lca`, `${B}/lcb`].sort());
    } finally {
      await q("ROLLBACK");
    }
  });
});
