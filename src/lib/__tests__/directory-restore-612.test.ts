import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";
import type { Db } from "../backup/engine";
import { buildDirectoryPayload, validateDirectoryPayload, dirMigrations, restoreDirectoryFirstRun, type DirectoryPayload } from "../backup/directory";
import { replaceDirectory } from "../backup/directory-restore";
import { BackupConflictError, BackupFileError } from "../backup/format";

// Card #612 S2c: a signed-in server administrator replaces the logins directory from a logins
// backup. The replace is AUTHORITATIVE for the links of every schedule the file covers, so the
// safety copy it saves first undoes it exactly (Codex PLAN r1–r3). Real migrations, real triggers,
// two schedule schemas.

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
const meta = { appVersion: "t", createdAt: "2026-12-03T00:00:00Z" };
const SB = "sb0000000000000000000000";
const ready = async () => new Set((await q(`SELECT id FROM yosched_dir.schedules WHERE status = 'ready'`)).rows.map((r) => r.id as string));

/** The logins backup of what is there now. */
async function file(): Promise<DirectoryPayload> {
  const d = asDb();
  return structuredClone(await buildDirectoryPayload(d, await dirMigrations(d), codec, meta));
}

/** One replace in its own transaction; the safety copy is kept in memory. */
async function replace(p: DirectoryPayload, caller = "uadmin") {
  let safety: DirectoryPayload | null = null;
  await q("BEGIN");
  try {
    const r = await replaceDirectory(asDb(), p, codec, {
      gatedIds: await ready(), actor: await claims(caller), meta,
      writeSafety: async (s) => { safety = structuredClone(s); return "pre-restore-test.yosched-backup"; },
    });
    await q("COMMIT");
    return { r, safety: safety as unknown as DirectoryPayload };
  } catch (e) {
    await q("ROLLBACK").catch(() => {});
    throw e;
  }
}

/** Everything a replace may change and its undo must bring back. */
async function state() {
  const logins = (await q(`SELECT id, email, name, "passwordHash", "totpSecret", "totpEnabled", "failedAttempts", "lockedUntil",
    "mustChangePassword", "isServerAdmin", "createdAt" FROM yosched_dir.logins ORDER BY id`)).rows;
  const links = (await q(`SELECT 'public' AS s, id, "loginId" FROM public.users UNION ALL SELECT 's_sb0000000000000000000000', id, "loginId" FROM s_sb0000000000000000000000.users ORDER BY 1, 2`)).rows;
  const mirror = (await q(`SELECT id, email, "passwordHash", "totpSecret" FROM public.users ORDER BY id`)).rows;
  const epoch = (await q(`SELECT epoch FROM yosched_dir.auth_state`)).rows[0]?.epoch ?? null;
  return { logins, links, mirror, epoch };
}
const link = async (schema: string, id: string) => (await q(`SELECT "loginId" FROM ${schema}.users WHERE id = $1`, [id])).rows[0]?.loginId ?? null;
const login = async (id: string) => (await q(`SELECT * FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0];
const setLinks = (p: DirectoryPayload, scheduleId: string, pairs: [string, string][]) => {
  p.links = [...(p.links ?? []).filter((l) => l.scheduleId !== scheduleId), ...pairs.map(([userId, loginId]) => ({ scheduleId, userId, loginId }))];
  p.counts.links = p.links.length;
};
const dropLogin = (p: DirectoryPayload, id: string) => {
  p.tables.logins = p.tables.logins.filter((l) => l.id !== id);
  p.counts.logins = p.tables.logins.length;
  p.links = (p.links ?? []).filter((l) => l.loginId !== id);
  p.counts.links = p.links.length;
};
const MAIN = "smain0000000000000000000";

beforeAll(async () => {
  db = await startTestPg(["public", "s_sb0000000000000000000000"], ["public", "s_sb0000000000000000000000"], async (admin, schema) => {
    if (schema !== "public") return;
    // The first schedule: the server administrator, R1 and R2 (each its own login), a shell.
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES
      ('gadmin', 'Administrators', ARRAY['users:view','users:edit'], 3, now()),
      ('gstaff', 'Staff', ARRAY['schedule:view'], 1, now())`);
    await admin.query(`INSERT INTO users (id, email, name, "passwordHash", "groupId", "isActive", "updatedAt") VALUES
      ('uadmin', 'admin@example.com', 'Admin', 'hash-admin', 'gadmin', true, now()),
      ('ur1', 'user-1@example.com', 'R One', 'hash-1', 'gstaff', true, now()),
      ('ur2', 'user-2@example.com', 'R Two', 'hash-2', 'gstaff', true, now()),
      ('ushell', NULL, 'Shell', NULL, 'gstaff', true, now())`);
  });
  await q(`SET search_path = public`);
  // A detached login (B), with two-factor sign-in; and a second ready schedule.
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "totpSecret", "totpEnabled", "updatedAt") VALUES ('lb', 'user-3@example.com', 'B', 'hash-b', 'enc:KEYB', true, now())`);
  await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ($1, 'cmain0000000000000000000', 'b', 'B', 's_sb0000000000000000000000', 'ready', now())`, [SB]);
  await q(`INSERT INTO s_sb0000000000000000000000.groups (id, name, permissions, "updatedAt") VALUES ('gb', 'Staff', ARRAY['schedule:view'], now())`);
  await q(`INSERT INTO s_sb0000000000000000000000.users (id, name, "groupId", "isActive", "loginId", "updatedAt") VALUES
    ('sb1', 'R One here', 'gb', true, 'ur1', now()), ('sb2', 'Shell here', 'gb', true, NULL, now())`);
}, 180_000);
afterAll(async () => { await db?.stop(); }, 60_000);

describe("card #612 S3a: the schedules a login may open (runs first: the seeded links)", () => {
  it("every ready schedule with an ACTIVE row for the login, sorted; inactive rows and other schedules excluded", async () => {
    const { schedulesForLogin } = await import("../directory/logins");
    const sched = await import("../directory/schedules");
    sched.setScheduleLoaderForTests(null); // the real directory: both ready schedules
    try {
    expect((await schedulesForLogin("ur1")).map((s) => s.id).sort()).toEqual([MAIN, SB].sort());
    expect((await schedulesForLogin("uadmin")).map((s) => s.id)).toEqual([MAIN]);
    expect(await schedulesForLogin("nobody")).toEqual([]);
    await q(`UPDATE s_sb0000000000000000000000.users SET "isActive" = false WHERE id = 'sb1'`);
    try {
      expect((await schedulesForLogin("ur1")).map((s) => s.id)).toEqual([MAIN]);
    } finally {
      await q(`UPDATE s_sb0000000000000000000000.users SET "isActive" = true WHERE id = 'sb1'`);
    }
    } finally {
      sched.setScheduleLoaderForTests(async () => [{ id: MAIN, companyId: "cmain0000000000000000000", companySlug: "main", slug: "main", name: "Main", schemaName: "public", status: "ready" }]);
    }
  });
});

describe("the logins backup carries the links of every schedule", () => {
  it("lists each ready schedule and every linked row", async () => {
    const p = await file();
    expect(p.schedules?.slice().sort()).toEqual([MAIN, SB].sort());
    const pairs = (p.links ?? []).map((l) => `${l.scheduleId}/${l.userId}/${l.loginId}`).sort();
    expect(pairs).toEqual([`${MAIN}/uadmin/uadmin`, `${MAIN}/ur1/ur1`, `${MAIN}/ur2/ur2`, `${SB}/sb1/ur1`].sort());
    expect(p.counts.links).toBe(4);
  });

  it("a damaged links or schedules part is refused", async () => {
    const d = asDb();
    const applied = await dirMigrations(d);
    const p = await file();
    expect(() => validateDirectoryPayload(p, applied)).not.toThrow();
    const bad = (f: (x: DirectoryPayload) => void) => () => { const x = structuredClone(p); f(x); validateDirectoryPayload(x, applied); };
    expect(bad((x) => { delete x.schedules; })).toThrow(BackupFileError);
    expect(bad((x) => { delete x.links; })).toThrow(BackupFileError);
    expect(bad((x) => { x.schedules = [MAIN, MAIN, SB]; })).toThrow(BackupFileError);
    expect(bad((x) => { x.schedules = [MAIN]; })).toThrow(BackupFileError); // a link names a schedule not listed
    expect(bad((x) => { x.links![0] = { ...x.links![0], loginId: "nobody" }; })).toThrow(BackupFileError);
    expect(bad((x) => { x.links!.push({ ...x.links![0] }); x.counts.links = x.links!.length; })).toThrow(BackupFileError);
    expect(bad((x) => { const l = x.links!.find((k) => k.userId === "ur2")!; l.loginId = "ur1"; })).toThrow(BackupFileError); // one login twice in a schedule
    expect(bad((x) => { (x.links![0] as Record<string, unknown>).extra = 1; })).toThrow(BackupFileError);
    expect(bad((x) => { x.counts.links = 99; })).toThrow(BackupFileError);
    // A 0.670.0 file: neither part.
    expect(() => { const x = structuredClone(p); delete x.schedules; delete x.links; delete x.counts.links; validateDirectoryPayload(x, applied); }).not.toThrow();
  });
});

describe("replacing the logins directory (a signed-in server administrator)", () => {
  it("1. a reassigned link: R1→A becomes R1→B, and the safety copy puts R1→A back with B detached", async () => {
    const before = await state();
    const f = await file();
    dropLogin(f, "ur1");
    setLinks(f, MAIN, [["uadmin", "uadmin"], ["ur2", "ur2"], ["ur1", "lb"]]);
    const { r, safety } = await replace(f);
    expect(await link("public", "ur1")).toBe("lb");
    expect(await link("s_sb0000000000000000000000", "sb1")).toBeNull();
    expect(await login("ur1")).toBeUndefined();
    expect((await q(`SELECT email FROM public.users WHERE id = 'ur1'`)).rows[0].email).toBeNull(); // card #753: no copy
    expect(r.safetyFile).toBe("pre-restore-test.yosched-backup");
    await replace(safety);
    const after = await state();
    expect(after.links).toEqual(before.links);
    expect(after.logins).toEqual(before.logins);
    expect(after.mirror).toEqual(before.mirror);
  });

  it("2. a row that had no login is given one by the file; the safety copy takes it away again", async () => {
    const f = await file();
    setLinks(f, SB, [["sb1", "ur1"], ["sb2", "lb"]]);
    const { safety } = await replace(f);
    expect(await link("s_sb0000000000000000000000", "sb2")).toBe("lb");
    await replace(safety);
    expect(await link("s_sb0000000000000000000000", "sb2")).toBeNull();
    expect(await link("s_sb0000000000000000000000", "sb1")).toBe("ur1");
  });

  it("3. a removed login comes back with its rows' links in both schedules", async () => {
    const f = await file();
    dropLogin(f, "ur1");
    const { r, safety } = await replace(f);
    expect([await link("public", "ur1"), await link("s_sb0000000000000000000000", "sb1")]).toEqual([null, null]);
    expect(r.unlinked).toBe(2);
    expect((await q(`SELECT email, "passwordHash" FROM public.users WHERE id = 'ur1'`)).rows[0]).toEqual({ email: null, passwordHash: null });
    await replace(safety);
    expect([await link("public", "ur1"), await link("s_sb0000000000000000000000", "sb1")]).toEqual(["ur1", "ur1"]);
    expect((await q(`SELECT email FROM public.users WHERE id = 'ur1'`)).rows[0].email).toBeNull(); // card #753: no copy
  });

  it("4. two rows swap their logins (public emails are unique), and the safety copy swaps them back", async () => {
    const before = await state();
    const f = await file();
    setLinks(f, MAIN, [["uadmin", "uadmin"], ["ur1", "ur2"], ["ur2", "ur1"]]);
    const { safety } = await replace(f);
    expect([await link("public", "ur1"), await link("public", "ur2")]).toEqual(["ur2", "ur1"]);
    const emails = (await q(`SELECT id, email FROM public.users WHERE id IN ('ur1','ur2') ORDER BY id`)).rows;
    expect(emails).toEqual([{ id: "ur1", email: null }, { id: "ur2", email: null }]); // card #753: no copy
    await replace(safety);
    const after = await state();
    expect([after.links, after.logins, after.mirror]).toEqual([before.links, before.logins, before.mirror]);
  });

  it("5. full state: replace then the safety copy gives back every link, login and mirrored credential", async () => {
    const before = await state();
    const f = await file();
    dropLogin(f, "ur2");
    setLinks(f, SB, [["sb2", "lb"]]);
    f.tables.logins = f.tables.logins.map((l) => (l.id === "lb" ? { ...l, passwordHash: "hash-b-old", totpSecret: null, totpEnabled: false } : l));
    const { safety } = await replace(f);
    expect((await login("lb")).passwordHash).toBe("hash-b-old");
    await replace(safety);
    const after = await state();
    expect(after.logins).toEqual(before.logins);
    expect(after.links).toEqual(before.links);
    expect(after.mirror).toEqual(before.mirror);
  });

  it("6. a schedule the file does not cover keeps its links, except to logins that are gone", async () => {
    const f = await file();
    f.schedules = [MAIN];
    f.links = f.links!.filter((l) => l.scheduleId === MAIN);
    f.counts.links = f.links.length;
    await q(`UPDATE s_sb0000000000000000000000.users SET "loginId" = 'lb' WHERE id = 'sb2'`);
    dropLogin(f, "lb");
    const { safety } = await replace(f);
    expect(await link("s_sb0000000000000000000000", "sb1")).toBe("ur1"); // survives: not covered, login still there
    expect(await link("s_sb0000000000000000000000", "sb2")).toBeNull(); // its login is gone
    await replace(safety);
    expect(await link("s_sb0000000000000000000000", "sb2")).toBe("lb");
    await q(`UPDATE s_sb0000000000000000000000.users SET "loginId" = NULL WHERE id = 'sb2'`);
  });

  it("7. a 0.670.0 file (no links) covers no schedule: surviving links stay, links to removed logins go", async () => {
    const f = await file();
    delete f.schedules; delete f.links; delete f.counts.links;
    dropLogin(f, "ur2");
    delete f.links; delete f.counts.links;
    const { safety } = await replace(f);
    expect([await link("public", "ur1"), await link("s_sb0000000000000000000000", "sb1"), await link("public", "ur2")]).toEqual(["ur1", "ur1", null]);
    await replace(safety);
    expect(await link("public", "ur2")).toBe("ur2");
  });

  it("8. two-factor keys are protected again; every session version moves past both values; a new epoch", async () => {
    const before = await state();
    const svBefore = (await login("ur1")).sessionVersion as number;
    const f = await file();
    f.tables.logins = f.tables.logins.map((l) => (l.id === "ur1" ? { ...l, sessionVersion: svBefore + 7 } : l));
    const { safety } = await replace(f);
    expect((await login("lb")).totpSecret).toBe("enc:KEYB");
    expect((await login("ur1")).sessionVersion).toBe(svBefore + 8);
    const s1 = await state();
    expect(s1.epoch).not.toBe(before.epoch);
    expect(s1.epoch).toBeTruthy();
    await replace(safety);
    expect((await login("ur1")).sessionVersion).toBe(svBefore + 9);
  });

  it("9. damaged input is refused and nothing changes", async () => {
    const before = await state();
    const f = await file();
    f.links![0] = { ...f.links![0], loginId: "nobody" };
    await expect(replace(f)).rejects.toBeInstanceOf(BackupFileError);
    const g = await file();
    (g as Record<string, unknown>).kind = "schedule";
    await expect(replace(g)).rejects.toThrow(/schedule backup/);
    const h = await file();
    h.migrations = [...h.migrations, "29990101000000_future"];
    await expect(replace(h)).rejects.toThrow(/newer YoSched/);
    expect(await state()).toEqual(before);
  });

  it("10. a file whose only server administrator could not sign in is refused (409), nothing changed", async () => {
    const before = await state();
    // Card #753 slice B: usable = a server administrator with an email and a password (no schedule needed).
    const f = await file();
    f.tables.logins = f.tables.logins.map((l) => (l.id === "uadmin" ? { ...l, passwordHash: null } : l));
    await expect(replace(f)).rejects.toBeInstanceOf(BackupConflictError);
    await expect(replace(f)).rejects.toThrow(/no server administrator/);
    expect(await state()).toEqual(before);
  });

  it("10b. card #753: a server administrator with no schedule access restores the logins backup", async () => {
    const f = await file();
    // The file links nobody to uadmin (the caller): no schedule access at all, still a usable server administrator.
    setLinks(f, MAIN, [["ur1", "ur1"], ["ur2", "ur2"]]);
    await replace(f);
    expect((await q(`SELECT count(*)::int AS n FROM public.users WHERE "loginId" = 'uadmin'`)).rows[0].n).toBe(0);
    expect((await q(`SELECT "isServerAdmin" FROM yosched_dir.logins WHERE id = 'uadmin'`)).rows[0].isServerAdmin).toBe(true);
    // Put the link back for the tests below (a file that links uadmin again).
    const back = await file();
    setLinks(back, MAIN, [["ur1", "ur1"], ["ur2", "ur2"], ["uadmin", "uadmin"]]);
    await replace(back);
  });

  it("11. the caller would lose sign-in management: refused (409), nothing changed", async () => {
    const before = await state();
    // Another usable server administrator, so only the caller check can refuse.
    await q(`UPDATE public.users SET "groupId" = 'gadmin' WHERE id = 'ur2'`);
    await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = true WHERE id = 'ur2'`);
    const mid = await state();
    const notAdmin = await file();
    notAdmin.tables.logins = notAdmin.tables.logins.map((l) => (l.id === "uadmin" ? { ...l, isServerAdmin: false } : l));
    await expect(replace(notAdmin)).rejects.toThrow(/could not manage sign-ins yourself/);
    const absent = await file();
    dropLogin(absent, "uadmin");
    await expect(replace(absent)).rejects.toBeInstanceOf(BackupConflictError);
    expect(await state()).toEqual(mid);
    await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = false WHERE id = 'ur2'`);
    await q(`UPDATE public.users SET "groupId" = 'gstaff' WHERE id = 'ur2'`);
    expect((await state()).links).toEqual(before.links);
  });

  it("12. a ready schedule whose gate is not held is refused (made meanwhile)", async () => {
    const f = await file();
    await q("BEGIN");
    try {
      await expect(replaceDirectory(asDb(), f, codec, { gatedIds: new Set([MAIN]), actor: await claims("uadmin"), meta, writeSafety: async () => "x" }))
        .rejects.toBeInstanceOf(BackupConflictError);
    } finally { await q("ROLLBACK"); }
  });

  it("13. links for a schedule this server doesn't have are counted as skipped", async () => {
    const before = await state();
    const f = await file();
    const GONE = "sgone000000000000000000";
    f.schedules = [...(f.schedules ?? []), GONE];
    setLinks(f, GONE, [["elsewhere1", "ur1"], ["elsewhere2", "lb"]]);
    setLinks(f, SB, [["sb1", "ur1"], ["nosuchrow", "lb"]]);
    const { r } = await replace(f);
    expect(r.skippedLinks).toBe(3);
    expect((await state()).links).toEqual(before.links);
  });
});

describe("card #612 S3a: the logins backup carries the server's security settings (format 3)", () => {
  const settings = async () => (await q(`SELECT "requireTotp", "deviceTrustDays" FROM yosched_dir.server_settings`)).rows[0];
  const copy = async () => (await q(`SELECT "requireTotp", "deviceTrustDays" FROM public.scheduling_preferences WHERE id = 'default'`)).rows[0];
  const setServer = (r: boolean, d: number) => q(`UPDATE yosched_dir.server_settings SET "requireTotp" = $1, "deviceTrustDays" = $2`, [r, d]);

  it("a new backup is format 3 with the settings; the old build (0.671.1, verbatim) refuses it", async () => {
    await q(`INSERT INTO public.scheduling_preferences (id) VALUES ('default') ON CONFLICT (id) DO NOTHING`);
    await setServer(false, 21);
    const p = await file();
    expect(p.format).toBe(11); // card #796 (card #613 slice 2: 10 adds the other servers): 9 adds the company backup part; card #753: 8 adds the server part; card #719 2b: 7 adds the tombstones; card #719: 6 adds the deleted flags; card #612 S4: format 4 also carries the company administrators; card #683: 5, names and addresses
    expect(p.serverSettings).toEqual({ requireTotp: false, deviceTrustDays: 21 });
    const old = await import("./fixtures/directory-validator-fe346e6");
    const applied = await dirMigrations(asDb());
    expect(() => old.validateDirectoryPayload(structuredClone(p), applied)).toThrow(BackupFileError);
    // …and only for the format: the same file as format 2, without the settings, it accepts.
    const asOld = structuredClone(p) as DirectoryPayload; asOld.format = 2; delete asOld.server; delete asOld.companyBackup; delete asOld.otherServers; delete asOld.companyMoves; delete asOld.serverSettings; delete asOld.companyAdmins; delete asOld.directory;
    expect(() => old.validateDirectoryPayload(asOld, applied)).not.toThrow();
  });

  it("format 3 without the settings, with extra keys, or with bad values is refused; format 2 with them is refused", async () => {
    const applied = await dirMigrations(asDb());
    const p = await file();
    const bad = (f: (x: DirectoryPayload & Record<string, unknown>) => void) => () => { const x = structuredClone(p) as DirectoryPayload & Record<string, unknown>; f(x); validateDirectoryPayload(x, applied); };
    expect(bad((x) => { delete x.serverSettings; })).toThrow(BackupFileError);
    expect(bad((x) => { x.serverSettings = { requireTotp: true, deviceTrustDays: 0 }; })).toThrow(BackupFileError);
    expect(bad((x) => { x.serverSettings = { requireTotp: true, deviceTrustDays: 366 }; })).toThrow(BackupFileError);
    expect(bad((x) => { x.serverSettings = { requireTotp: "yes" as unknown as boolean, deviceTrustDays: 5 }; })).toThrow(BackupFileError);
    expect(bad((x) => { x.serverSettings = { requireTotp: true, deviceTrustDays: 5, extra: 1 } as never; })).toThrow(BackupFileError);
    expect(bad((x) => { x.format = 2; delete x.server; delete x.companyBackup; delete x.otherServers; delete x.companyMoves; })).toThrow(BackupFileError);
    expect(bad((x) => { x.format = 12 as never; })).toThrow(BackupFileError); // card #613 slice 3a: 11 is known now; 12 is not
    expect(bad((x) => { x.format = 3; delete x.server; delete x.companyBackup; delete x.otherServers; delete x.companyMoves; })).toThrow(BackupFileError); // card #612 S4: format 3 with company administrators
    expect(bad((x) => { x.format = 4; delete x.server; delete x.companyBackup; delete x.otherServers; delete x.companyMoves; })).toThrow(BackupFileError); // card #683: format 4 with names and addresses
  });

  it("replacing from a format-3 file sets the settings (card #753: the first schedule's old copy is left alone); the safety copy puts them back", async () => {
    await setServer(false, 30);
    const copyBefore = await copy();
    const p = await file();
    p.serverSettings = { requireTotp: true, deviceTrustDays: 4 };
    const { safety } = await replace(p);
    expect(await settings()).toEqual({ requireTotp: true, deviceTrustDays: 4 });
    expect(await copy()).toEqual(copyBefore);
    expect(safety.format).toBe(11); // card #796 (card #613 slice 2: 10 adds the other servers): 9 adds the company backup part; card #753: 8 adds the server part
    expect(safety.serverSettings).toEqual({ requireTotp: false, deviceTrustDays: 30 });
    await replace(safety);
    expect(await settings()).toEqual({ requireTotp: false, deviceTrustDays: 30 });
    expect(await copy()).toEqual(copyBefore);
  });

  it("first run: a format-3 file restored on an empty directory sets the settings too (format 2 leaves them)", async () => {
    const p3 = await file();
    p3.serverSettings = { requireTotp: true, deviceTrustDays: 6 };
    const p2 = structuredClone(p3); p2.format = 2; delete p2.server; delete p2.companyBackup; delete p2.serverSettings; delete p2.companyAdmins; delete p2.directory;
    for (const [p, want] of [[p3, { requireTotp: true, deviceTrustDays: 6 }], [p2, { requireTotp: false, deviceTrustDays: 30 }]] as const) {
      await setServer(false, 30);
      await q("BEGIN");
      try {
        // An empty directory, in this transaction only (rolled back below).
        await q(`SET LOCAL session_replication_role = replica`);
        await q(`UPDATE public.users SET "loginId" = NULL; UPDATE s_sb0000000000000000000000.users SET "loginId" = NULL; DELETE FROM yosched_dir.logins`);
        await q(`SET LOCAL session_replication_role = origin`);
        await restoreDirectoryFirstRun(asDb(), p, codec);
        expect(await settings()).toEqual(want);
      } finally {
        await q("ROLLBACK");
      }
    }
  });

  it("a format-2 file (before 0.672.0) leaves the settings alone", async () => {
    await setServer(true, 9);
    const p = await file();
    p.format = 2; delete p.server; delete p.companyBackup; delete p.otherServers; delete p.companyMoves;
    delete p.serverSettings;
    delete p.companyAdmins;
    delete p.directory;
    await replace(p);
    expect(await settings()).toEqual({ requireTotp: true, deviceTrustDays: 9 });
    await setServer(false, 30);
  });
});
