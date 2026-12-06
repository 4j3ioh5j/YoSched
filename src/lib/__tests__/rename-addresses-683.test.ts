import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #683: renaming a schedule or a company, with an optional address change. On a REAL Postgres (a
// private embedded server; never the live database). The rule tested first: an address that was ever used
// stays reserved for its own schedule or company, so a browser tab left open on an old address can never
// reach (or save into) a different one.

let pg: TestPg;
let main: string; // the first company
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const schedAddrs = async (companyId: string) =>
  (await q(`SELECT slug, "scheduleId", live FROM yosched_dir.schedule_addresses WHERE "companyId" = $1 ORDER BY slug`, [companyId])).rows;
const coAddrs = async () => (await q(`SELECT slug, "companyId", live FROM yosched_dir.company_addresses ORDER BY slug`)).rows;

beforeAll(async () => {
  pg = await startTestPg(["public"], ["public"], async (admin, schema) => {
    // Card #686: the first schedule has a user, so first-run setup is closed and new schedules may become ready.
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gfirst', 'Administrators', ARRAY['users:view'], 3, now())`);
    await admin.query(`INSERT INTO users (id, email, name, "passwordHash", "groupId", "isActive", "updatedAt") VALUES ('ufirst', 'user-9@example.com', 'First', 'hash-9', 'gfirst', true, now())`);
  });
  main = (await q(`SELECT "companyId" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].companyId;
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, now())`);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

async function actor(id = "ladmin") {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0].sessionVersion as number;
  return { loginId: id, sv, ep: await getDirEpoch() };
}

describe("card #683: an old address stays reserved", () => {
  it("every existing company and schedule has exactly one live address, equal to its slug (backfill)", async () => {
    expect(await coAddrs()).toEqual([{ slug: "main", companyId: main, live: true }]);
    expect(await schedAddrs(main)).toEqual([{ slug: "main", scheduleId: "smain0000000000000000000", live: true }]);
  });

  it("a renamed schedule's old address can't be given to a new schedule, by any path", async () => {
    const { provisionSchedule, SlugTakenError } = await import("@/lib/directory/provision");
    const { renameSchedule } = await import("@/lib/directory/rename");
    const a = await provisionSchedule({ companyId: main, name: "Alpha", slug: "alpha", creator: { loginId: "ladmin", name: "Server Admin" } });
    expect(await renameSchedule(await actor(), { scheduleId: a.id, name: "Alpha Two", slug: "alpha-two" })).toEqual({ name: "Alpha Two", slug: "alpha-two" });
    expect((await schedAddrs(main)).filter((r) => r.scheduleId === a.id)).toEqual([
      { slug: "alpha", scheduleId: a.id, live: false },
      { slug: "alpha-two", scheduleId: a.id, live: true },
    ]);
    // A new schedule (create; copy and both package imports insert through the same row) at the old address.
    await expect(provisionSchedule({ companyId: main, name: "Beta", slug: "alpha", creator: { loginId: "ladmin", name: "A" } }))
      .rejects.toBeInstanceOf(SlugTakenError);
    // A raw insert (as an older build, or a package importer, would write it) is refused by the database itself.
    await expect(q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt")
      VALUES ('sraw000000000000000000000', $1, 'alpha', 'Raw', 's_sraw000000000000000000000', 'provisioning', now())`, [main]))
      .rejects.toMatchObject({ code: "23505" });
    // Another existing schedule renamed onto it.
    await expect(renameSchedule(await actor(), { scheduleId: "smain0000000000000000000", name: "Main", slug: "alpha" }))
      .rejects.toBeInstanceOf(SlugTakenError);
    expect((await q(`SELECT slug FROM yosched_dir.schedules WHERE id = 'smain0000000000000000000'`)).rows[0].slug).toBe("main");
  });

  it("a schedule takes its own old address back; the one it leaves stays reserved", async () => {
    const { renameSchedule } = await import("@/lib/directory/rename");
    const { provisionSchedule, SlugTakenError } = await import("@/lib/directory/provision");
    const a = (await q(`SELECT id FROM yosched_dir.schedules WHERE slug = 'alpha-two'`)).rows[0].id as string;
    expect(await renameSchedule(await actor(), { scheduleId: a, name: "Alpha", slug: "alpha" })).toEqual({ name: "Alpha", slug: "alpha" });
    expect((await schedAddrs(main)).filter((r) => r.scheduleId === a)).toEqual([
      { slug: "alpha", scheduleId: a, live: true },
      { slug: "alpha-two", scheduleId: a, live: false },
    ]);
    await expect(provisionSchedule({ companyId: main, name: "Gamma", slug: "alpha-two", creator: { loginId: "ladmin", name: "A" } }))
      .rejects.toBeInstanceOf(SlugTakenError);
  });

  it("the same values change nothing and add no address", async () => {
    const { renameSchedule } = await import("@/lib/directory/rename");
    const before = await schedAddrs(main);
    expect(await renameSchedule(await actor(), { scheduleId: "smain0000000000000000000", name: "Main", slug: "main" })).toEqual({ name: "Main", slug: "main" });
    expect(await schedAddrs(main)).toEqual(before);
  });

  it("a renamed company's old address can't be given to another company", async () => {
    const { createCompany, CompanySlugTakenError } = await import("@/lib/directory/company-admin");
    const { renameCompany } = await import("@/lib/directory/rename");
    const x = await createCompany(await actor(), { name: "Ex", slug: "ex" });
    expect(await renameCompany(await actor(), { companyId: x.id, name: "Ex Two", slug: "ex-two" })).toEqual({ name: "Ex Two", slug: "ex-two" });
    expect((await coAddrs()).filter((r) => r.companyId === x.id)).toEqual([
      { slug: "ex", companyId: x.id, live: false },
      { slug: "ex-two", companyId: x.id, live: true },
    ]);
    await expect(createCompany(await actor(), { name: "Why", slug: "ex" })).rejects.toBeInstanceOf(CompanySlugTakenError);
    await expect(renameCompany(await actor(), { companyId: main, name: "Main", slug: "ex" })).rejects.toBeInstanceOf(CompanySlugTakenError);
    await expect(q(`INSERT INTO yosched_dir.companies (id, slug, name, status, "updatedAt") VALUES ('craw000000000000000000000', 'ex', 'Raw', 'importing', now())`))
      .rejects.toMatchObject({ code: "23505" });
  });

  it("a stale tab's API call on the old address finds no schedule (never a different one)", async () => {
    const { findScheduleBySlugs, listSchedules } = await import("@/lib/directory/schedules");
    await listSchedules({ fresh: true });
    expect(await findScheduleBySlugs("main", "alpha-two")).toBeNull();
    expect(await findScheduleBySlugs("ex", "anything")).toBeNull();
  });
});

describe("card #683: an old address forwards (one hop, to the current one)", () => {
  it("a schedule renamed twice: both old addresses lead to the current one, with the rest of the path and the query", async () => {
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const { renameSchedule } = await import("@/lib/directory/rename");
    const { forwardTarget, currentAddress } = await import("@/lib/directory/addresses");
    const d = await provisionSchedule({ companyId: main, name: "Delta", slug: "delta", creator: { loginId: "ladmin", name: "Server Admin" } });
    await renameSchedule(await actor(), { scheduleId: d.id, name: "Delta", slug: "d2" });
    await renameSchedule(await actor(), { scheduleId: d.id, name: "Delta", slug: "d3" });
    expect(await forwardTarget("main", "delta", "/staff?x=1")).toBe("/main/d3/staff?x=1");
    expect(await forwardTarget("main", "d2", "/")).toBe("/main/d3");
    expect(await forwardTarget("main", "d3", "/staff")).toBeNull(); // already current
    expect(await forwardTarget("main", "nowhere", "/")).toBeNull();
    expect(await currentAddress("main", "d3")).toBe("main/d3");
  });

  it("a company and its schedule both renamed: every mix of old and new forwards", async () => {
    const { createCompany } = await import("@/lib/directory/company-admin");
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const { renameSchedule, renameCompany } = await import("@/lib/directory/rename");
    const { forwardTarget } = await import("@/lib/directory/addresses");
    const c = await createCompany(await actor(), { name: "North", slug: "north" });
    const s = await provisionSchedule({ companyId: c.id, name: "Ward", slug: "ward", creator: { loginId: "ladmin", name: "Server Admin" } });
    await renameSchedule(await actor(), { scheduleId: s.id, name: "Ward 2", slug: "ward-2" });
    await renameCompany(await actor(), { companyId: c.id, name: "North East", slug: "north-east" });
    expect(await forwardTarget("north", "ward", "/a?b=c")).toBe("/north-east/ward-2/a?b=c");
    expect(await forwardTarget("north", "ward-2", "/")).toBe("/north-east/ward-2");
    expect(await forwardTarget("north-east", "ward", "/")).toBe("/north-east/ward-2");
    expect(await forwardTarget("north-east", "ward-2", "/")).toBeNull();
    // Another company's schedule address under this company's old address leads nowhere.
    expect(await forwardTarget("north", "main", "/")).toBeNull();
  });

  it("the schedule list is current right after a rename (no 5-second window on the old address)", async () => {
    const { listSchedules, setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
    const { renameSchedule, renameCompany } = await import("@/lib/directory/rename");
    setScheduleLoaderForTests(null); // the real directory (the test setup stubs it)
    const ward = (await q(`SELECT id, "companyId" FROM yosched_dir.schedules WHERE slug = 'ward-2'`)).rows[0] as { id: string; companyId: string };
    await listSchedules({ fresh: true });
    await renameSchedule(await actor(), { scheduleId: ward.id, name: "Ward 3", slug: "ward-3" });
    expect((await listSchedules()).find((s) => s.id === ward.id)).toMatchObject({ slug: "ward-3", companySlug: "north-east" });
    await renameCompany(await actor(), { companyId: ward.companyId, name: "Northeast", slug: "northeast" });
    expect((await listSchedules()).find((s) => s.id === ward.id)).toMatchObject({ slug: "ward-3", companySlug: "northeast" });
  });
});

describe("card #683: who may rename, and when", () => {
  it("a login that isn't an administrator of the company, an ended session, an unknown or unready schedule: refused, nothing changed", async () => {
    const { renameSchedule, renameCompany, ScheduleNotReadyError } = await import("@/lib/directory/rename");
    const { NotCompanyAdminError, CompanyInputError } = await import("@/lib/directory/company-admin");
    const { SessionEndedError, NotServerAdminError } = await import("@/lib/directory/dir-write");
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "updatedAt") VALUES ('lplain', 'user-2@example.com', 'Plain', now()) ON CONFLICT DO NOTHING`);
    await expect(renameSchedule(await actor("lplain"), { scheduleId: "smain0000000000000000000", name: "X", slug: "x" })).rejects.toBeInstanceOf(NotCompanyAdminError);
    await expect(renameCompany(await actor("lplain"), { companyId: main, name: "X", slug: "x" })).rejects.toBeInstanceOf(NotServerAdminError);
    const stale = { ...(await actor()), sv: -1 };
    await expect(renameSchedule(stale, { scheduleId: "smain0000000000000000000", name: "X", slug: "x" })).rejects.toBeInstanceOf(SessionEndedError);
    await expect(renameCompany(stale, { companyId: main, name: "X", slug: "x" })).rejects.toBeInstanceOf(SessionEndedError);
    await expect(renameSchedule(await actor(), { scheduleId: "snone", name: "X", slug: "x" })).rejects.toBeInstanceOf(CompanyInputError);
    await expect(renameCompany(await actor(), { companyId: "cnone", name: "X", slug: "x" })).rejects.toBeInstanceOf(CompanyInputError);
    await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt")
      VALUES ('sprov000000000000000000000', $1, 'prov', 'Prov', 's_sprov000000000000000000000', 'provisioning', now())`, [main]);
    await expect(renameSchedule(await actor(), { scheduleId: "sprov000000000000000000000", name: "X", slug: "x" })).rejects.toBeInstanceOf(ScheduleNotReadyError);
    expect((await q(`SELECT slug FROM yosched_dir.schedules WHERE id IN ('smain0000000000000000000', 'sprov000000000000000000000') ORDER BY id`)).rows)
      .toEqual([{ slug: "main" }, { slug: "prov" }]);
    expect((await q(`SELECT slug FROM yosched_dir.companies WHERE id = $1`, [main])).rows[0].slug).toBe("main");
  });
});

describe("card #733: the Admin pages find a company or schedule by any address it held", () => {
  it("every address a company or schedule held (current or old) names it; anything else names nothing", async () => {
    const { companyIdByAddress, scheduleIdByAddress } = await import("@/lib/directory/addresses");
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const { renameSchedule } = await import("@/lib/directory/rename");
    const a = await provisionSchedule({ companyId: main, name: "Lookup", slug: "lookup-733", creator: { loginId: "ladmin", name: "Server Admin" } });
    await renameSchedule(await actor(), { scheduleId: a.id, name: "Lookup", slug: "lookup-733b" });
    expect(await scheduleIdByAddress(main, "lookup-733")).toBe(a.id);
    expect(await scheduleIdByAddress(main, "lookup-733b")).toBe(a.id);
    expect(await scheduleIdByAddress("cnone", "lookup-733")).toBeNull();
    expect(await scheduleIdByAddress(main, "nothing-733")).toBeNull();
    const held = await coAddrs();
    expect(held.length).toBeGreaterThan(0);
    for (const r of held) expect(await companyIdByAddress(r.slug as string), r.slug as string).toBe(r.companyId);
    expect(await companyIdByAddress("nothing-733")).toBeNull();
  }, 60_000);
});
