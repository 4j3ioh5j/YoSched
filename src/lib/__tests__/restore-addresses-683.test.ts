import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";
import type { Db } from "../backup/engine";
import { buildDirectoryPayload, validateDirectoryPayload, dirMigrations, type DirectoryPayload } from "../backup/directory";
import { replaceDirectory } from "../backup/directory-restore";
import { BackupConflictError, BackupFileError } from "../backup/format";
import { ADDRESS_INVARIANT } from "../backup/directory-meta";

// Card #683: the logins backup (format 5) carries the names and addresses of the companies and
// schedules. A restore MERGES the addresses (it never releases one, and this server's owner keeps an
// address it holds), takes back the file's names and current addresses where it can, skips what this
// server doesn't have, and must end with one current address per company and schedule. Real
// migrations and triggers; two schedules; never the live database.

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
const MAIN = "smain0000000000000000000";
const CO = "cmain0000000000000000000";
const SB = "sb0000000000000000000000";
const SB_SCHEMA = `s_${SB}`; // card #686: the storage name is exactly s_<id>
const ready = async () => new Set((await q(`SELECT id FROM yosched_dir.schedules WHERE status = 'ready'`)).rows.map((r) => r.id as string));

async function file(): Promise<DirectoryPayload> {
  const d = asDb();
  return structuredClone(await buildDirectoryPayload(d, await dirMigrations(d), codec, meta));
}
async function replace(p: DirectoryPayload) {
  let safety: DirectoryPayload | null = null;
  await q("BEGIN");
  try {
    const r = await replaceDirectory(asDb(), p, codec, {
      gatedIds: await ready(), actor: await claims("uadmin"), meta,
      writeSafety: async (s) => { safety = structuredClone(s); return "pre-restore-test.yosched-backup"; },
    });
    await q("COMMIT");
    return { r, safety: safety as unknown as DirectoryPayload };
  } catch (e) {
    await q("ROLLBACK").catch(() => {});
    throw e;
  }
}
const names = async () => ({
  companies: (await q(`SELECT id, slug, name FROM yosched_dir.companies ORDER BY id`)).rows,
  schedules: (await q(`SELECT id, slug, name FROM yosched_dir.schedules ORDER BY id`)).rows,
  coAddr: (await q(`SELECT slug, "companyId", live FROM yosched_dir.company_addresses ORDER BY slug`)).rows,
  scAddr: (await q(`SELECT "companyId", slug, "scheduleId", live FROM yosched_dir.schedule_addresses ORDER BY "companyId", slug`)).rows,
});
const renameSb = (slug: string, name = "B") => q(`UPDATE yosched_dir.schedules SET slug = $2, name = $3 WHERE id = $1`, [SB, slug, name]);
const renameCo = (slug: string, name = "Main") => q(`UPDATE yosched_dir.companies SET slug = $2, name = $3 WHERE id = $1`, [CO, slug, name]);

beforeAll(async () => {
  db = await startTestPg(["public", SB_SCHEMA], ["public", SB_SCHEMA], async (admin, schema) => {
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Administrators', ARRAY['users:view','users:edit'], 3, now())`);
    await admin.query(`INSERT INTO users (id, email, name, "passwordHash", "groupId", "isActive", "updatedAt") VALUES
      ('uadmin', 'user-1@example.com', 'Admin', 'hash-admin', 'gadmin', true, now())`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ($1, $2, 'b', 'B', $3, 'ready', now())`, [SB, CO, SB_SCHEMA]);
  await q(`INSERT INTO ${SB_SCHEMA}.groups (id, name, permissions, "updatedAt") VALUES ('gb', 'Staff', ARRAY['schedule:view'], now())`);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await db?.stop();
}, 60_000);

describe("card #683: the logins backup carries the names and addresses (format 5)", () => {
  it("every active company, ready schedule and address they ever had", async () => {
    await renameSb("b2", "B two");
    const p = await file();
    expect(p.format).toBe(11); // card #796 (card #613 slice 2: 10 adds the other servers): 9 adds the company backup part; card #753: 8 adds the server part; card #719 2b: 7 adds the tombstones; card #719: 6 adds the deleted flags
    expect(p.directory).toEqual({
      companies: [{ id: CO, slug: "main", name: "Main", deletedAt: null }],
      schedules: [{ id: SB, companyId: CO, slug: "b2", name: "B two", schemaName: SB_SCHEMA, deletedAt: null, deletedWithCompany: false },
        { id: MAIN, companyId: CO, slug: "main", name: "Main", schemaName: "public", deletedAt: null, deletedWithCompany: false }],
      companyAddresses: [{ slug: "main", companyId: CO, live: true }],
      scheduleAddresses: [
        { companyId: CO, slug: "b", scheduleId: SB, live: false },
        { companyId: CO, slug: "b2", scheduleId: SB, live: true },
        { companyId: CO, slug: "main", scheduleId: MAIN, live: true },
      ],
      erased: { companies: [], schedules: [], companyAddresses: [], scheduleAddresses: [] }, // card #719 2b
    });
    await renameSb("b", "B");
  });

  it("the validator refuses a damaged or inconsistent part, and format 4 with it", async () => {
    const good = await file();
    const migrations = await dirMigrations(asDb());
    expect(() => validateDirectoryPayload(structuredClone(good), migrations)).not.toThrow();
    const bad: ((p: DirectoryPayload) => void)[] = [
      (p) => { delete p.directory; },
      (p) => { p.format = 4; delete p.server; delete p.companyBackup; delete p.otherServers; delete p.companyMoves; },
      (p) => { (p.directory as unknown as Record<string, unknown>).extra = []; },
      (p) => { p.directory!.companies[0].name = " "; },
      (p) => { p.directory!.companies.push({ ...p.directory!.companies[0] }); },
      (p) => { p.directory!.schedules[0].slug = "Bad Slug"; },
      (p) => { (p.directory!.schedules[0] as Record<string, unknown>).extra = 1; },
      (p) => { p.directory!.schedules.find((s) => s.id === SB)!.schemaName = "public"; },
      (p) => { p.directory!.schedules.find((s) => s.id === MAIN)!.schemaName = "s_main"; },
      (p) => { p.directory!.schedules.find((s) => s.id === SB)!.schemaName = "pg_catalog"; },
      // Card #686: the storage name is exactly s_<id> (a rebuild makes that schema), and an id is
      // short lowercase letters and digits only.
      (p) => { p.directory!.schedules.find((s) => s.id === SB)!.schemaName = "s_b"; },
      (p) => { p.directory!.schedules.find((s) => s.id === SB)!.schemaName = `s_${SB}x`; },
      (p) => { const s = p.directory!.schedules.find((x) => x.id === SB)!; s.id = "sb-1"; s.schemaName = "s_sb-1";
        for (const a of p.directory!.scheduleAddresses) if (a.scheduleId === SB) a.scheduleId = "sb-1"; },
      (p) => { const id = "s" + "b".repeat(38); const s = p.directory!.schedules.find((x) => x.id === SB)!; s.id = id; s.schemaName = `s_${id}`;
        for (const a of p.directory!.scheduleAddresses) if (a.scheduleId === SB) a.scheduleId = id; },
      (p) => { p.directory!.schedules.find((s) => s.id === SB)!.companyId = "cnone"; },
      (p) => { p.directory!.companyAddresses.push({ slug: "other", companyId: CO, live: true }); }, // two current
      (p) => { p.directory!.companyAddresses[0].live = false; }, // none current
      (p) => { p.directory!.companyAddresses.push({ slug: "x", companyId: "cnone", live: false }); },
      (p) => { p.directory!.scheduleAddresses.push({ companyId: CO, slug: "b", scheduleId: MAIN, live: false }); }, // repeated key
      (p) => { p.directory!.scheduleAddresses.push({ companyId: CO, slug: "zz", scheduleId: "snone", live: false }); },
      (p) => { p.directory!.scheduleAddresses.find((a) => a.scheduleId === SB)!.slug = "not-its-slug"; }, // current ≠ slug
      (p) => { p.directory!.scheduleAddresses.find((a) => a.scheduleId === SB)!.live = "yes" as unknown as boolean; },
    ];
    for (const [i, f] of bad.entries()) {
      const p = structuredClone(good);
      f(p);
      expect(() => validateDirectoryPayload(p, migrations), `case ${i}`).toThrow(BackupFileError);
    }
  });
});

describe("card #683: a restore merges the names and addresses", () => {
  it("takes back the file's names and addresses; every address either side ever had stays reserved and forwards; the safety copy puts the names back", async () => {
    await renameSb("front", "Front desk");
    await renameCo("acme", "Acme");
    const p = await file();
    await renameSb("night", "Night");
    await renameCo("acme-west", "Acme West");
    const before = await names();
    const { r, safety } = await replace(p);
    expect(r).toMatchObject({ renamed: 2, keptAddresses: 0, skippedAddresses: 0, skippedEntities: 0 });
    const after = await names();
    expect(after.companies).toEqual([{ id: CO, slug: "acme", name: "Acme" }]);
    expect(after.schedules.find((s) => s.id === SB)).toEqual({ id: SB, slug: "front", name: "Front desk" });
    expect(after.coAddr).toEqual([
      { slug: "acme", companyId: CO, live: true }, { slug: "acme-west", companyId: CO, live: false }, { slug: "main", companyId: CO, live: false },
    ]);
    expect(after.scAddr.filter((a) => a.scheduleId === SB)).toEqual([
      { companyId: CO, slug: "b", scheduleId: SB, live: false }, { companyId: CO, slug: "b2", scheduleId: SB, live: false },
      { companyId: CO, slug: "front", scheduleId: SB, live: true }, { companyId: CO, slug: "night", scheduleId: SB, live: false },
    ]);
    const { forwardTarget } = await import("@/lib/directory/addresses");
    expect(await forwardTarget("acme-west", "night", "/staff?m=2026-12")).toBe("/acme/front/staff?m=2026-12");
    expect(await forwardTarget("main", "b", "/")).toBe("/acme/front");
    // The safety copy is the exact undo of the names; the addresses stay reserved (none is ever released).
    const undo = await replace(safety);
    expect(undo.r).toMatchObject({ renamed: 2 });
    const back = await names();
    expect(back.companies).toEqual(before.companies);
    expect(back.schedules).toEqual(before.schedules);
    expect(back.coAddr.map((a) => [a.slug, a.live])).toEqual([["acme", false], ["acme-west", true], ["main", false]]);
    await renameSb("b", "B");
    await renameCo("main", "Main");
  });

  it("an address this server gives another schedule stays with it: the file's row is skipped, and its schedule keeps its address", async () => {
    const p = await file();
    // The file's schedule B had "old" (retired) and is now at "taken"; here both belong to the first schedule.
    p.directory!.scheduleAddresses.push({ companyId: CO, slug: "old", scheduleId: SB, live: false });
    const sbAddr = p.directory!.scheduleAddresses.find((a) => a.scheduleId === SB && a.live)!;
    sbAddr.live = false;
    p.directory!.scheduleAddresses.push({ companyId: CO, slug: "taken", scheduleId: SB, live: true });
    p.directory!.schedules.find((s) => s.id === SB)!.slug = "taken";
    p.directory!.schedules.find((s) => s.id === SB)!.name = "B renamed";
    await q(`INSERT INTO yosched_dir.schedule_addresses ("companyId", slug, "scheduleId", live) VALUES ($1, 'old', $2, false), ($1, 'taken', $2, false)`, [CO, MAIN]);
    const { r } = await replace(p);
    expect(r).toMatchObject({ renamed: 1, keptAddresses: 1, skippedAddresses: 2, skippedEntities: 0 });
    const after = await names();
    expect(after.schedules.find((s) => s.id === SB)).toEqual({ id: SB, slug: "b", name: "B renamed" });
    expect(after.scAddr.filter((a) => ["old", "taken"].includes(a.slug as string)).map((a) => a.scheduleId)).toEqual([MAIN, MAIN]);
    await q(`UPDATE yosched_dir.schedules SET name = 'B' WHERE id = $1`, [SB]);
  });

  it("a company or schedule this server doesn't have is skipped and counted; its addresses aren't added", async () => {
    const p = await file();
    p.directory!.companies.push({ id: "cgone00000000000000000000", slug: "gone", name: "Gone", deletedAt: null });
    p.directory!.companyAddresses.push({ slug: "gone", companyId: "cgone00000000000000000000", live: true });
    p.directory!.schedules.push({ id: "sgone00000000000000000000", companyId: CO, slug: "gone", name: "Gone", schemaName: "s_sgone00000000000000000000", deletedAt: null, deletedWithCompany: false });
    p.directory!.scheduleAddresses.push({ companyId: CO, slug: "gone", scheduleId: "sgone00000000000000000000", live: true });
    const before = await names();
    const { r } = await replace(p);
    expect(r).toMatchObject({ renamed: 0, keptAddresses: 0, skippedAddresses: 0, skippedEntities: 2 });
    expect(await names()).toEqual(before);
  });

  it("a format-4 file leaves the names and addresses alone", async () => {
    const p = await file();
    p.format = 4; delete p.server; delete p.companyBackup; delete p.otherServers; delete p.companyMoves;
    delete p.directory;
    await renameSb("later", "Later");
    const before = await names();
    const { r } = await replace(p);
    expect(r).toMatchObject({ renamed: 0, keptAddresses: 0, skippedAddresses: 0, skippedEntities: 0 });
    expect(await names()).toEqual(before);
    await renameSb("b", "B");
  });

  it("a directory that would end without one current address per schedule: refused (409), nothing changed", async () => {
    const p = await file();
    p.directory!.schedules.find((s) => s.id === SB)!.name = "Would change";
    // A damaged directory here, outside what the backup reads: a schedule still being made with no
    // current address (written around the triggers; only a test can do this).
    await q(`SET session_replication_role = replica; INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt")
      VALUES ('snoaddr000000000000000000', '${CO}', 'noaddr', 'No address', 's_noaddr', 'provisioning', now()); SET session_replication_role = origin`);
    const logins = (await q(`SELECT id, "sessionVersion" FROM yosched_dir.logins ORDER BY id`)).rows;
    const before = await names();
    try {
      await expect(replace(p)).rejects.toThrow(new BackupConflictError(ADDRESS_INVARIANT));
      expect(await names()).toEqual(before);
      expect((await q(`SELECT id, "sessionVersion" FROM yosched_dir.logins ORDER BY id`)).rows).toEqual(logins);
    } finally {
      await q(`DELETE FROM yosched_dir.schedules WHERE id = 'snoaddr000000000000000000'`);
    }
  });
});

describe("card #733 slice 2: a restore keeps old reserved addresses, and refuses one in use", () => {
  it("a company once called \"server\" and a schedule once called \"schedules\": the file restores, both old links forward, the next backup validates", async () => {
    // What the old server does when told to rename them: the old names stay as retired addresses.
    await renameCo("server", "Server Co"); await renameCo("acme", "Acme");
    await renameSb("schedules", "Sched"); await renameSb("icu", "ICU");
    const p = await file();
    expect(p.directory!.companyAddresses).toContainEqual({ slug: "server", companyId: CO, live: false });
    expect(p.directory!.scheduleAddresses).toContainEqual({ companyId: CO, slug: "schedules", scheduleId: SB, live: false });
    const applied = await dirMigrations(asDb());
    expect(() => validateDirectoryPayload(structuredClone(p) as unknown, applied)).not.toThrow();
    await renameSb("night", "Night"); await renameCo("acme-west", "Acme West");
    const { r } = await replace(p);
    expect(r).toMatchObject({ renamed: 2, skippedAddresses: 0 });
    const after = await names();
    expect(after.coAddr).toContainEqual({ slug: "server", companyId: CO, live: false });
    expect(after.scAddr).toContainEqual({ companyId: CO, slug: "schedules", scheduleId: SB, live: false });
    const { forwardTarget } = await import("@/lib/directory/addresses");
    expect(await forwardTarget("server", "icu", "/staff")).toBe("/acme/icu/staff");
    expect(await forwardTarget("acme", "schedules", "/staff")).toBe("/acme/icu/staff");
    const next = await file();
    expect(() => validateDirectoryPayload(next as unknown, applied)).not.toThrow();
  }, 60_000);

  it("a file where a company or schedule USES a reserved address: refused, nothing changed", async () => {
    const before = await names();
    const co = await file();
    co.directory!.companies.find((c) => c.id === CO)!.slug = "server";
    for (const a of co.directory!.companyAddresses) if (a.companyId === CO) a.live = a.slug === "server";
    await expect(replace(co)).rejects.toThrow(/Rename that company on the old server/);
    const sc = await file();
    sc.directory!.schedules.find((s) => s.id === SB)!.slug = "schedules";
    for (const a of sc.directory!.scheduleAddresses) if (a.scheduleId === SB) a.live = a.slug === "schedules";
    await expect(replace(sc)).rejects.toThrow(/Rename that schedule on the old server/);
    expect(await names()).toEqual(before);
  }, 60_000);
});
