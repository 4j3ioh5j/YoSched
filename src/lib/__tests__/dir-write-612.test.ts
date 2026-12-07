import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";
import { readCatalog, type Db } from "@/lib/backup/engine";
import { topoOrder } from "@/lib/backup/tables";

// Card #612 S3a (PLAN r5 R1″): every login and server-settings write runs in dirWrite, which
// takes its locks in one order and rechecks the session asking for the write under the row
// lock. On a REAL Postgres (a private embedded server; never the live database).

const SRC = path.resolve(__dirname, "../..");
let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
type M = { dw: typeof import("@/lib/directory/dir-write"); L: typeof import("@/lib/directory/logins"); client: typeof import("@/lib/directory/client") };
let m: M;

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  m = { dw: await import("@/lib/directory/dir-write"), L: await import("@/lib/directory/logins"), client: await import("@/lib/directory/client") };
}, 180_000);
afterAll(async () => { await m?.client.closeDirPrisma(); await pg?.stop(); }, 60_000);

async function reset() {
  await q(`SET session_replication_role = replica;
    DELETE FROM public.users; DELETE FROM public.groups; DELETE FROM yosched_dir.logins; DELETE FROM public.scheduling_preferences;
    INSERT INTO public.scheduling_preferences (id) VALUES ('default');
    INSERT INTO public.groups (id, name, permissions, "updatedAt") VALUES ('g1', 'Admins', ARRAY['users:edit'], now());
    INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "sessionVersion") VALUES
      ('la', 'user-1@example.com', 'A', 'h', true, 4), ('lb', 'user-2@example.com', 'B', 'h', true, 7), ('lc', 'user-3@example.com', 'C', 'h', false, 1);
    INSERT INTO public.users (id, name, "groupId", "loginId", "updatedAt") VALUES ('ua', 'A', 'g1', 'la', now()), ('ub', 'B', 'g1', 'lb', now()), ('uc', 'C', 'g1', 'lc', now());
    SET session_replication_role = origin;`);
}
const epoch = () => m.L.getDirEpoch();
const actor = async (id: string, over: Partial<{ sv: number; ep: string }> = {}) => {
  const sv = (await q(`SELECT "sessionVersion" AS v FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0]?.v ?? 0;
  return { loginId: id, sv: over.sv ?? sv, ep: over.ep ?? await epoch() };
};
const email = async (id: string) => (await q(`SELECT email FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0]?.email;

describe("card #612 S3a: dirWrite", () => {
  it("DIR_TOUCHED_TABLES is in the restore's topological order", async () => {
    await q(`SET search_path = public`);
    const db: Db = {
      query: async <T,>(sql: string, ...p: unknown[]) => (await pg.admin.query(sql, p)).rows as T[],
      exec: async (sql: string, ...p: unknown[]) => (await pg.admin.query(sql, p)).rowCount ?? 0,
    };
    const order = topoOrder(await readCatalog(db)).filter((t) => (m.dw.DIR_TOUCHED_TABLES as readonly string[]).includes(t));
    expect(order).toEqual([...m.dw.DIR_TOUCHED_TABLES]);
  });

  it("T4: every schedule table a directory function or mirror touches is in DIR_TOUCHED_TABLES", async () => {
    await q(`SET search_path = public`);
    const tables = (await q(`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public'`)).rows.map((r) => r.t as string);
    const fns = (await q(`SELECT p.proname AS name, p.prosrc AS src FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'yosched_dir'`)).rows as { name: string; src: string }[];
    expect(fns.length).toBeGreaterThan(3);
    const touched = new Set<string>();
    for (const f of fns) {
      for (const t of tables) if (new RegExp(`(^|[^a-z_])"?${t}"?([^a-z_]|$)`).test(f.src.replace(/yosched_dir\."?\w+"?/g, ""))) touched.add(t);
    }
    // Card #753 slice B: the mirrors and the schedule-side admin checks are gone, so none is left today.
    expect([...touched].filter((t) => !(m.dw.DIR_TOUCHED_TABLES as readonly string[]).includes(t))).toEqual([]);
  });

  it("the plan: tables, then users rows, then logins, then the epoch; the advisory lock only when guarded, last", () => {
    const sch = [{ id: "s2", schemaName: "s_b", tables: ["groups", "users", "scheduling_preferences"] }, { id: "s1", schemaName: "public", tables: ["users", "groups", "scheduling_preferences"] }];
    const labels = (o: Parameters<typeof m.dw.dirWritePlan>[0]) => m.dw.dirWritePlan(o, sch).map((s) => s.label);
    // Card #753 slice C: no server setting is written into a schedule since slice B, so no write locks the
    // first schedule's preferences row (the prefs option is gone; an old caller's flag is ignored).
    expect(labels({ logins: ["lb", "la"], prefs: true, guarded: true } as Parameters<typeof m.dw.dirWritePlan>[0])).toEqual([
      "ROW EXCLUSIVE public.groups", "ROW EXCLUSIVE public.scheduling_preferences", "ROW EXCLUSIVE public.users",
      "ROW EXCLUSIVE s_b.groups", "ROW EXCLUSIVE s_b.scheduling_preferences", "ROW EXCLUSIVE s_b.users",
      "public.users rows FOR UPDATE", "s_b.users rows FOR UPDATE",
      "logins FOR UPDATE", "epoch", "advisory",
    ]);
    expect(labels({ logins: ["la"] })).not.toContain("advisory");
    expect(m.dw.dirWritePlan({ logins: ["lb", "la", "lb"] }, sch).find((s) => s.label === "logins FOR UPDATE")!.params).toEqual([["la", "lb"]]);
  });

  it("a session that ended writes nothing (version moved, epoch moved, login gone)", async () => {
    await reset();
    for (const a of [await actor("la", { sv: 3 }), await actor("la", { ep: "old-epoch" }), { loginId: "gone", sv: 1, ep: await epoch() }]) {
      await expect(m.L.adminSetEmail(a, "lc", "user-9@example.com")).rejects.toBeInstanceOf(m.dw.SessionEndedError);
    }
    expect(await email("lc")).toBe("user-3@example.com");
  });

  it("a caller who is no longer a server administrator writes nothing", async () => {
    await reset();
    await expect(m.L.adminSetEmail(await actor("lc"), "la", "user-9@example.com")).rejects.toBeInstanceOf(m.dw.NotServerAdminError);
    expect(await email("la")).toBe("user-1@example.com");
  });

  it("a current session writes; card #753: the first schedule's users row gets no copy", async () => {
    await reset();
    await m.L.adminSetEmail(await actor("la"), "lc", "user-9@example.com");
    expect(await email("lc")).toBe("user-9@example.com");
    expect((await q(`SELECT email FROM public.users WHERE id = 'uc'`)).rows[0].email).toBeNull();
  });

  it("two administrators acting on each other at once: no deadlock", async () => {
    for (let round = 0; round < 5; round++) {
      await reset();
      const [a, b] = [await actor("la"), await actor("lb")];
      const results = await Promise.allSettled([m.L.adminSetEmail(a, "lb", "user-7@example.com"), m.L.adminSetEmail(b, "la", "user-8@example.com")]);
      for (const r of results) {
        if (r.status === "rejected") expect(r.reason, String(r.reason)).toBeInstanceOf(m.dw.SessionEndedError); // the other's write ended this session first
      }
      expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    }
  });

  it("the server security settings save through dirWrite; turning two-factor on needs the caller's own", async () => {
    await reset();
    await expect(m.L.saveServerSecurity(await actor("la"), { requireTotp: true, deviceTrustDays: 9 })).rejects.toBeInstanceOf(m.L.OwnTotpRequiredError);
    await m.L.saveServerSecurity(await actor("la"), { requireTotp: false, deviceTrustDays: 9 });
    expect((await q(`SELECT "deviceTrustDays" AS d FROM yosched_dir.server_settings`)).rows[0].d).toBe(9);
    // Card #753 slice B: the first schedule's old copy is no longer written.
    expect((await q(`SELECT "deviceTrustDays" AS d FROM public.scheduling_preferences`)).rows.map((r) => r.d)).toEqual([30]);
  });

  it("the pending two-factor count is server-wide: active logins without it, inactive rows and enrolled logins excluded", async () => {
    await reset();
    expect(await m.L.countActiveLoginsWithoutTotp()).toBe(3);
    await q(`UPDATE public.users SET "isActive" = false WHERE id = 'uc'`);
    await q(`UPDATE yosched_dir.logins SET "totpEnabled" = true WHERE id = 'la'`);
    expect(await m.L.countActiveLoginsWithoutTotp()).toBe(1);
    expect(await m.L.loginMaySignIn("lc")).toBe(false);
    expect(await m.L.loginMaySignIn("lb")).toBe(true);
  });
});

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) return n === "__tests__" || n === "generated" ? [] : files(p);
    return /\.(ts|tsx)$/.test(n) && !/\.test\.tsx?$/.test(n) ? [p] : [];
  });
}

describe("card #612 S3a: T5, source rules", () => {
  const all = files(SRC).map((f) => ({ f: path.relative(SRC, f), text: readFileSync(f, "utf8") }));

  it("the server-admins lock is taken only in dirWrite's guarded branch", () => {
    expect(all.filter((x) => /advisoryXactLock\([^)]*server-admins/.test(x.text)).map((x) => x.f)).toEqual([]);
    // The lock's key as code (a quoted string), not a mention in a comment.
    expect(all.filter((x) => /["'`](yosched_dir:)?server-admins/.test(x.text)).map((x) => x.f)).toEqual(["lib/directory/dir-write.ts"]);
  });

  it("no directory transaction outside dirWrite and the backup service", () => {
    // Card #753: server-auto.ts reads the server's backup state in one read-only snapshot.
    // Card #753 E2: server-restore.ts moves companies and schedules made after the file to Deleted, inside the
    // whole-server run's restore fence (as service.ts's restores do).
    // Card #795: backup-marks.ts bounds each Backup due mark with SET LOCAL timeouts; it reads yosched_dir.schedules
    // and writes only a schedule's backup_status (no directory row, so no dirWrite lock order applies).
    // Card #796 S4: company-auto.ts reads a company's backup state, and the people its file names, each in one
    // read-only snapshot (its writes go through dirWrite).
    const allowed = new Set(["lib/directory/dir-write.ts", "lib/backup/service.ts", "lib/backup/server-auto.ts", "lib/backup/server-restore.ts", "lib/backup/backup-marks.ts", "lib/backup/company-auto.ts"]);
    expect(all.filter((x) => /dirPrisma\(\)\.\$transaction/.test(x.text) && !allowed.has(x.f)).map((x) => x.f)).toEqual([]);
  });

  it("no write to logins outside logins.ts (the restore modules write it in SQL)", () => {
    const writes = /\.login\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/;
    expect(all.filter((x) => writes.test(x.text) && x.f !== "lib/directory/logins.ts").map((x) => x.f)).toEqual([]);
  });
});
