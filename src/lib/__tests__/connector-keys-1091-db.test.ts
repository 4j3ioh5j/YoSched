import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { NextResponse } from "next/server";
import { hashSync } from "bcryptjs";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #1091 (PLAN APPROVED #7890) on a REAL Postgres (a private embedded server; never the live one):
// - the Connect dialog's list is the person's own keys, for admins too;
// - everyone's keys are listed and revoked at /api/settings/connector-keys (users:edit only, with the connector off too);
// - stopped keys are deleted 7 days after they stop, whenever a list is read or a key is made;
// - a working key that a call would refuse says why (blockedBy);
// - keys stopped by a sign-in change still count toward the cap, and the refusal says so.

const st = vi.hoisted(() => {
  process.env.TOTP_ENCRYPTION_KEY = "cd".repeat(32);
  return { who: { loginId: "L1" } };
});
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: () => ({ allowed: true, retryAfterMs: 0 }) }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/login-log", () => ({ logLogin: async () => {} }));
vi.mock("@/lib/auth-guard", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth-guard")>()),
  // The cookie session of st.who in the schedule the request runs in (as getSession reads it, permission check included).
  getSession: async (perm?: string) => {
    const { currentScheduleRef } = await import("@/lib/schedule-context");
    const { getEpoch } = await import("@/lib/auth-epoch");
    const s = currentScheduleRef()!.schemaName;
    const u = (await pg.admin.query(`SELECT u.id, u."staffId", g.permissions FROM ${s}.users u JOIN ${s}.groups g ON g.id = u."groupId" WHERE u."loginId" = $1 AND u."isActive"`, [st.who.loginId])).rows[0];
    if (!u) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }), session: null };
    if (perm && !(u.permissions as string[]).includes(perm)) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }), session: null };
    const sv = (await pg.admin.query(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [st.who.loginId])).rows[0].sessionVersion as number;
    return { error: null, userId: u.id, loginId: st.who.loginId, permissions: u.permissions, staffId: u.staffId,
      actor: { loginId: st.who.loginId, sv, ep: await getEpoch() } };
  },
}));

let pg: TestPg;
let SA: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const PW = "pw-connector-1091";
const DAY = 86_400_000;
const as = (loginId: string) => { st.who = { loginId }; };

async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  return runInScheduleId(SA, fn);
}
async function dialog(method: "GET" | "POST" | "DELETE", body?: unknown, id?: string): Promise<Response> {
  const r = await import("@/app/api/schedule/merge/connector-keys/route");
  const req = new Request(`http://x/yosched/a/b/api/schedule/merge/connector-keys${id ? `?id=${id}` : ""}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return inSchedule(() => r[method](req));
}
async function admin(method: "GET" | "DELETE", id?: string): Promise<Response> {
  const r = await import("@/app/api/settings/connector-keys/route");
  const req = new Request(`http://x/yosched/a/b/api/settings/connector-keys${id !== undefined ? `?id=${id}` : ""}`, { method });
  return inSchedule(() => r[method](req));
}
let n = 0;
/** A key row put straight in the table (its secret is never used here). */
async function rawKey(userId: string, loginId: string, o: { revokedDaysAgo?: number; expiresInDays?: number; sv?: number } = {}): Promise<string> {
  const id = (++n).toString(16).padStart(24, "0");
  const { getEpoch } = await import("@/lib/auth-epoch");
  const { epochHash } = await import("@/lib/device-trust");
  const eh = epochHash(await getEpoch());
  const now = Date.now();
  await q(`INSERT INTO public.connector_keys (id, "userId", "loginId", name, "secretHash", sv, "epochHash", "createdAt", "expiresAt", "revokedAt", scope)
    VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8, $9, 'send')`,
  [id, userId, loginId, `K${n}`, "0".repeat(64), o.sv ?? 0, eh, new Date(now + (o.expiresInDays ?? 30) * DAY), o.revokedDaysAgo === undefined ? null : new Date(now - o.revokedDaysAgo * DAY)]);
  return id;
}
const exists = async (id: string) => (await q(`SELECT 1 FROM public.connector_keys WHERE id = $1`, [id])).rowCount === 1;
type Row = { id: string; state: string; mine: boolean; owner: string; blockedBy: string | null } & Record<string, unknown>;

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  SA = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  const hash = hashSync(PW, 4);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "sessionVersion", "passwordHash", "updatedAt") VALUES
    ('L1', 'user-1@example.com', 'Person One', 0, $1, now()),
    ('L2', 'user-2@example.com', 'Person Two', 0, $1, now()),
    ('LADM', 'user-3@example.com', 'Admin Three', 0, $1, now()),
    ('LSET', 'user-4@example.com', 'Admin Four', 0, $1, now()),
    ('LCAP', 'user-5@example.com', 'Person Five', 0, $1, now())`, [hash]);
  // gadm: users:edit without settings:view (review #7890); gset: both.
  await q(`INSERT INTO public.groups (id, name, permissions, "updatedAt") VALUES ('gsch', 'Scheduler', ARRAY['schedule:edit'], now()),
    ('gadm', 'Admin', ARRAY['schedule:edit','users:edit','users:view'], now()),
    ('gset', 'Admin with settings', ARRAY['schedule:edit','users:edit','users:view','settings:view'], now()),
    ('gview', 'Viewer', ARRAY[]::text[], now())`);
  await q(`INSERT INTO public.merge_settings (id, "connectorEnabled", "updatedAt") VALUES ('default', true, now())`);
  await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "updatedAt") VALUES ('u1', 'Person One', 'gsch', 'L1', now()),
    ('u2', 'Person Two', 'gsch', 'L2', now()), ('uadm', 'Admin Three', 'gadm', 'LADM', now()), ('uset', 'Admin Four', 'gset', 'LSET', now()),
    ('ucap', 'Person Five', 'gsch', 'LCAP', now())`);
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
}, 240_000);

afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 180_000);

describe("card #1091: stopped keys are deleted 7 days after they stop", () => {
  it("a dialog GET deletes everyone's keys revoked or expired over 7 days ago, with their sent file; newer, ended and working keys stay; the audit stays", async () => {
    const oldRevoked = await rawKey("u2", "L2", { revokedDaysAgo: 8 });
    const oldExpired = await rawKey("u2", "L2", { expiresInDays: -8 });
    const newRevoked = await rawKey("u2", "L2", { revokedDaysAgo: 6 });
    const newExpired = await rawKey("u2", "L2", { expiresInDays: -6 });
    const ended = await rawKey("u2", "L2", { sv: 99 });
    const working = await rawKey("u2", "L2");
    await q(`INSERT INTO public.connector_files ("userId", "keyId", "fileName", bytes, size, sha256, "sentAt") VALUES ('u2', $1, 'a.xlsx', '\\x00', 1, $2, now())`, [oldRevoked, "a".repeat(64)]);
    await q(`INSERT INTO public.connector_audit (id, at, "keyId", "keyName", "userId", "loginId", "userName", kind, cells, outcome) VALUES ('aud1', now(), $1, 'K', 'u2', 'L2', 'Person Two', 'get', 1, 'ok')`, [oldRevoked]);
    as("L1");
    expect((await dialog("GET")).status).toBe(200);
    expect(await exists(oldRevoked)).toBe(false);
    expect(await exists(oldExpired)).toBe(false);
    for (const id of [newRevoked, newExpired, ended, working]) expect(await exists(id), id).toBe(true);
    expect((await q(`SELECT count(*)::int AS n FROM public.connector_files WHERE "keyId" = $1`, [oldRevoked])).rows[0].n).toBe(0);
    expect((await q(`SELECT count(*)::int AS n FROM public.connector_audit WHERE id = 'aud1'`)).rows[0].n).toBe(1);
  });

  it("the admin GET and making a key prune too", async () => {
    const a = await rawKey("u2", "L2", { revokedDaysAgo: 9 });
    as("LSET");
    expect((await admin("GET")).status).toBe(200);
    expect(await exists(a)).toBe(false);
    const b = await rawKey("u2", "L2", { expiresInDays: -10 });
    as("L1");
    expect((await dialog("POST", { name: "Office", days: 30, password: PW })).status).toBe(201);
    expect(await exists(b)).toBe(false);
  });
});

describe("card #1091: the dialog lists only your own keys", () => {
  it("an admin's dialog list is their own keys; canManageAll is false; isAdmin and settingsView say where everyone's are", async () => {
    await rawKey("u1", "L1");
    const mineSet = await rawKey("uset", "LSET");
    as("LSET");
    const b = await (await dialog("GET")).json() as { canManageAll: boolean; isAdmin: boolean; settingsView: boolean; keys: Row[] };
    expect(b.canManageAll).toBe(false);
    expect(b.isAdmin).toBe(true);
    expect(b.settingsView).toBe(true);
    expect(b.keys.map((k) => k.id)).toEqual([mineSet]);
    expect(b.keys.every((k) => k.mine)).toBe(true);
    as("LADM");
    const c = await (await dialog("GET")).json() as { isAdmin: boolean; settingsView: boolean; keys: Row[] };
    expect([c.isAdmin, c.settingsView, c.keys.length]).toEqual([true, false, 0]);
    as("L1");
    const d = await (await dialog("GET")).json() as { isAdmin: boolean; keys: Row[] };
    expect(d.isAdmin).toBe(false);
    expect(d.keys.every((k) => k.owner === "Person One" && k.mine)).toBe(true);
  });
});

describe("card #1091: /api/settings/connector-keys", () => {
  it("users:edit only: 403 for anyone else, the dialog's merge permission is not enough", async () => {
    as("L1");
    expect((await admin("GET")).status).toBe(403);
    const k = await rawKey("u2", "L2");
    expect((await admin("DELETE", k)).status).toBe(403);
    expect((await q(`SELECT "revokedAt" FROM public.connector_keys WHERE id = $1`, [k])).rows[0].revokedAt).toBeNull();
  });

  it("lists every person's keys (never a token or hash), with the connector off and without the merge permission (review #7890: users:edit without settings:view too)", async () => {
    await q(`UPDATE public.merge_settings SET "connectorEnabled" = false`);
    await q(`UPDATE public.groups SET permissions = ARRAY['users:edit'] WHERE id = 'gadm'`);
    try {
      as("LADM");
      const r = await admin("GET");
      expect(r.status).toBe(200);
      const b = await r.json() as { connectorEnabled: boolean; keys: Row[] };
      expect(b.connectorEnabled).toBe(false);
      expect(new Set(b.keys.map((k) => k.owner))).toEqual(new Set(["Person One", "Person Two", "Admin Four"]));
      const text = JSON.stringify(b);
      expect(text).not.toMatch(/secretHash|token|ysk_|"sv"|epochHash/);
      for (const k of b.keys) expect(Object.keys(k).sort()).toEqual(["blockedBy", "createdAt", "expiresAt", "id", "lastUsedAt", "mine", "name", "owner", "scope", "state"]);
      // The dialog's route still refuses while the connector is off.
      expect((await dialog("GET")).status).toBe(403);
    } finally {
      await q(`UPDATE public.merge_settings SET "connectorEnabled" = true`);
      await q(`UPDATE public.groups SET permissions = ARRAY['schedule:edit','users:edit','users:view'] WHERE id = 'gadm'`);
    }
  });

  it("DELETE revokes another person's key (200), then 404; a bad id 400; with the connector off too", async () => {
    const k = await rawKey("u2", "L2");
    await q(`UPDATE public.merge_settings SET "connectorEnabled" = false`);
    try {
      as("LADM");
      expect((await admin("DELETE", k)).status).toBe(200);
      expect((await q(`SELECT "revokedAt" FROM public.connector_keys WHERE id = $1`, [k])).rows[0].revokedAt).not.toBeNull();
      expect((await admin("DELETE", k)).status).toBe(404);
      expect((await admin("DELETE", "nope")).status).toBe(400);
      expect((await admin("DELETE")).status).toBe(400);
    } finally {
      await q(`UPDATE public.merge_settings SET "connectorEnabled" = true`);
    }
  });

  it("both lists say the same state for the same key (active, revoked, expired, ended)", async () => {
    const ids = { active: await rawKey("u1", "L1"), revoked: await rawKey("u1", "L1", { revokedDaysAgo: 1 }), expired: await rawKey("u1", "L1", { expiresInDays: -1 }), ended: await rawKey("u1", "L1", { sv: 42 }) };
    as("L1");
    const own = (await (await dialog("GET")).json()).keys as Row[];
    as("LSET");
    const all = (await (await admin("GET")).json()).keys as Row[];
    for (const [state, id] of Object.entries(ids)) {
      const a = own.find((k) => k.id === id)!, b = all.find((k) => k.id === id)!;
      expect([a.state, b.state], id).toEqual([state, state]);
      expect(a.blockedBy).toEqual(b.blockedBy);
    }
  });
});

describe("card #1091: a working key a call would refuse says Blocked and why (review #7890)", () => {
  it("connector off, then the owner without the import permission; revoked/ended keys are never 'blocked'", async () => {
    const k = await rawKey("u2", "L2");
    const gone = await rawKey("u2", "L2", { revokedDaysAgo: 1 });
    as("LSET");
    const get = async () => (await (await admin("GET")).json()).keys as Row[];
    expect((await get()).find((x) => x.id === k)!.blockedBy).toBeNull();
    await q(`UPDATE public.merge_settings SET "connectorEnabled" = false`);
    expect((await get()).find((x) => x.id === k)!.blockedBy).toBe("connector-off");
    expect((await get()).find((x) => x.id === gone)!.blockedBy).toBeNull();
    await q(`UPDATE public.merge_settings SET "connectorEnabled" = true`);
    await q(`UPDATE public.users SET "groupId" = 'gview' WHERE id = 'u2'`);
    try {
      const row = (await get()).find((x) => x.id === k)!;
      expect([row.state, row.blockedBy]).toEqual(["active", "no-permission"]);
    } finally {
      await q(`UPDATE public.users SET "groupId" = 'gsch' WHERE id = 'u2'`);
    }
  });
});

describe("card #1091: keys stopped by a sign-in change count toward the cap (review #7890)", () => {
  it("10 ended keys still refuse an 11th with a message that says stopped keys count; revoking one makes room", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push(await rawKey("ucap", "LCAP", { sv: 7 }));
    as("LCAP");
    const list = (await (await dialog("GET")).json()).keys as Row[];
    expect(list.filter((k) => k.state === "ended").length).toBe(10);
    const r = await dialog("POST", { name: "Eleventh", days: 30, password: PW });
    expect(r.status).toBe(409);
    expect((await r.json()).error).toMatch(/stopped ones count too.*Show stopped keys/);
    expect((await dialog("DELETE", undefined, ids[0])).status).toBe(200);
    expect((await dialog("POST", { name: "Eleventh", days: 30, password: PW })).status).toBe(201);
  });
});
