import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { NextResponse } from "next/server";
import { hashSync } from "bcryptjs";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #1029 S1: connector keys on a REAL Postgres (a private embedded server; never the live one). The keys
// route (cookie session, mocked to the signed-in login) makes, lists and revokes keys; the ping route takes a key
// only. Every refusal in the approved plan's hostile-path list, against the real tables.

const st = vi.hoisted(() => {
  process.env.TOTP_ENCRYPTION_KEY = "cd".repeat(32);
  return { who: { loginId: "L1", sv: undefined as number | undefined, ep: undefined as string | undefined }, logs: [] as unknown[], limited: new Set<string>() };
});
// The in-memory limiter, switchable per key (the tests make more keys a minute than it allows).
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: (key: string) => (st.limited.has(key) ? { allowed: false, retryAfterMs: 1000 } : { allowed: true, retryAfterMs: 0 }) }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/login-log", () => ({ logLogin: async (e: unknown) => { st.logs.push(e); } }));
vi.mock("@/lib/auth-guard", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth-guard")>()),
  // The cookie session of st.who in the schedule the request runs in (as getSession reads it).
  getSession: async () => {
    const { currentScheduleRef } = await import("@/lib/schedule-context");
    const { getEpoch } = await import("@/lib/auth-epoch");
    const s = currentScheduleRef()!.schemaName;
    const u = (await pg.admin.query(`SELECT u.id, u."staffId", g.permissions FROM ${s}.users u JOIN ${s}.groups g ON g.id = u."groupId" WHERE u."loginId" = $1 AND u."isActive"`, [st.who.loginId])).rows[0];
    if (!u) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }), session: null };
    const sv = (await pg.admin.query(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [st.who.loginId])).rows[0].sessionVersion as number;
    return { error: null, userId: u.id, loginId: st.who.loginId, permissions: u.permissions, staffId: u.staffId,
      actor: { loginId: st.who.loginId, sv: st.who.sv ?? sv, ep: st.who.ep ?? await getEpoch() } };
  },
}));

let pg: TestPg;
let SA: string;
const SB = "cschedb00000000000000c29b";
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const PW = "pw-connector-1029";
const as = (loginId: string, o: { sv?: number; ep?: string } = {}) => { st.who = { loginId, sv: o.sv, ep: o.ep }; };

async function inSchedule<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  return runInScheduleId(id, fn);
}
async function keys(method: "GET" | "POST" | "DELETE", body?: unknown, o: { sched?: string; id?: string } = {}): Promise<Response> {
  const r = await import("@/app/api/schedule/merge/connector-keys/route");
  const url = `http://x/yosched/a/b/api/schedule/merge/connector-keys${o.id ? `?id=${o.id}` : ""}`;
  const req = new Request(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return inSchedule(o.sched ?? SA, () => r[method](req));
}
// Card #1091: everyone's keys moved to Settings › File Import (users:edit).
async function adminKeys(method: "GET" | "DELETE", id?: string): Promise<Response> {
  const r = await import("@/app/api/settings/connector-keys/route");
  return inSchedule(SA, () => r[method](new Request(`http://x/yosched/a/b/api/settings/connector-keys${id ? `?id=${id}` : ""}`, { method })));
}
async function ping(auth: string | null, o: { sched?: string; cookie?: boolean } = {}): Promise<Response> {
  const { GET } = await import("@/app/api/connector/ping/route");
  const h: Record<string, string> = {};
  if (auth !== null) h.authorization = auth;
  if (o.cookie) h.cookie = "authjs.session-token=abc";
  return inSchedule(o.sched ?? SA, () => GET(new Request("http://x/yosched/a/b/api/connector/ping", { headers: h })));
}
async function makeKey(name = "Office PC", extra: Record<string, unknown> = {}, sched?: string): Promise<{ id: string; token: string }> {
  const r = await keys("POST", { name, days: 30, password: PW, ...extra }, { sched });
  expect(r.status, await r.clone().text()).toBe(201);
  return r.json();
}
const bearer = (t: string) => `Bearer ${t}`;

beforeAll(async () => {
  pg = await startTestPg(["public", "s_c2"]);
  SA = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  const company = (await q(`SELECT "companyId" FROM yosched_dir.schedules WHERE id = $1`, [SA])).rows[0].companyId;
  await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ($1, $2, 'second', 'Second', 's_c2', 'ready', now())`, [SB, company]);
  await q(`UPDATE yosched_dir.schedules SET name = 'First Schedule' WHERE id = $1`, [SA]);
  const hash = hashSync(PW, 4);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "sessionVersion", "passwordHash", "updatedAt") VALUES
    ('L1', 'user-1@example.com', 'Person One', 0, $1, now()),
    ('L2', 'user-2@example.com', 'Person Two', 0, $1, now()),
    ('LADM', 'user-3@example.com', 'Admin Three', 0, $1, now()),
    ('LT', 'user-4@example.com', 'Totp Four', 0, $1, now())`, [hash]);
  for (const s of ["public", "s_c2"]) {
    await q(`INSERT INTO ${s}.groups (id, name, permissions, "updatedAt") VALUES ('gsch', 'Scheduler', ARRAY['schedule:edit'], now()),
      ('gadm', 'Admin', ARRAY['schedule:edit','users:edit','users:view'], now()), ('gview', 'Viewer', ARRAY[]::text[], now())`);
    await q(`INSERT INTO ${s}.merge_settings (id, "connectorEnabled", "updatedAt") VALUES ('default', true, now())`);
  }
  await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "updatedAt") VALUES ('u1', 'Person One', 'gsch', 'L1', now()),
    ('u2', 'Person Two', 'gsch', 'L2', now()), ('uadm', 'Admin Three', 'gadm', 'LADM', now()), ('ut', 'Totp Four', 'gsch', 'LT', now())`);
  await q(`INSERT INTO s_c2.users (id, name, "groupId", "loginId", "updatedAt") VALUES ('v1', 'Person One', 'gsch', 'L1', now())`);
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
}, 240_000);

afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 180_000);

describe("card #1029: making a key", () => {
  it("made with the password; shown once; only its hash kept; Test connection names the schedule and the person", async () => {
    as("L1");
    st.logs.length = 0;
    const k = await makeKey();
    expect(k.token).toMatch(/^ysk_[0-9a-f]{24}_[A-Za-z0-9_-]{43}$/);
    const row = (await q(`SELECT * FROM public.connector_keys WHERE id = $1`, [k.id])).rows[0];
    expect(row.loginId).toBe("L1");
    expect(row.userId).toBe("u1");
    expect(JSON.stringify(row)).not.toContain(k.token.slice(29));
    const p = await ping(bearer(k.token));
    expect(p.status).toBe(200);
    expect(p.headers.get("cache-control")).toBe("no-store");
    const body = await p.json();
    expect(body).toMatchObject({ ok: true, schedule: "First Schedule", person: "Person One", keyName: "Office PC" });
    // The list never shows the token again.
    const list = await (await keys("GET")).json();
    expect(JSON.stringify(list)).not.toContain(k.token.slice(29));
    expect(list.keys.find((x: { id: string }) => x.id === k.id)).toMatchObject({ state: "active", mine: true });
    // No log line carries the secret.
    expect(JSON.stringify(st.logs)).not.toContain(k.token.slice(29));
  });

  it("a wrong or missing password is refused, counted as a failed attempt, and makes no key", async () => {
    as("L2");
    const before = (await q(`SELECT count(*)::int AS n FROM public.connector_keys`)).rows[0].n;
    expect((await keys("POST", { name: "X", days: 30, password: "nope" })).status).toBe(401);
    expect((await keys("POST", { name: "X", days: 30 })).status).toBe(400);
    expect((await q(`SELECT "failedAttempts" FROM yosched_dir.logins WHERE id = 'L2'`)).rows[0].failedAttempts).toBe(1);
    expect((await q(`SELECT count(*)::int AS n FROM public.connector_keys`)).rows[0].n).toBe(before);
    // A good try clears the count.
    await makeKey("L2 key");
    expect((await q(`SELECT "failedAttempts" FROM yosched_dir.logins WHERE id = 'L2'`)).rows[0].failedAttempts).toBe(0);
  });

  it("too many tries a minute: 429 before the password is read", async () => {
    as("L2");
    st.limited.add("connector-create:L2");
    expect((await keys("POST", { name: "X", days: 30, password: "nope" })).status).toBe(429);
    st.limited.clear();
    expect((await q(`SELECT "failedAttempts" FROM yosched_dir.logins WHERE id = 'L2'`)).rows[0].failedAttempts).toBe(0);
  });

  it("a locked login is refused even with the right password", async () => {
    await q(`UPDATE yosched_dir.logins SET "lockedUntil" = now() + interval '10 minutes' WHERE id = 'L2'`);
    as("L2");
    expect((await keys("POST", { name: "X", days: 30, password: PW })).status).toBe(423);
    await q(`UPDATE yosched_dir.logins SET "lockedUntil" = NULL WHERE id = 'L2'`);
  });

  it("a login with two-factor needs its code: missing and wrong codes refused, the right one accepted", async () => {
    const { encrypt } = await import("@/lib/crypto");
    const { generateSecret, generateSync } = await import("otplib");
    const secret = generateSecret();
    await q(`UPDATE yosched_dir.logins SET "totpEnabled" = true, "totpSecret" = $1 WHERE id = 'LT'`, [encrypt(secret)]);
    as("LT");
    const missing = await keys("POST", { name: "T", days: 30, password: PW });
    expect(missing.status).toBe(400);
    expect((await missing.json()).needTotp).toBe(true);
    const good = generateSync({ secret });
    const wrong = good === "000000" ? "111111" : "000000";
    expect((await keys("POST", { name: "T", days: 30, password: PW, totpCode: wrong })).status).toBe(401);
    expect((await keys("POST", { name: "T", days: 30, password: PW, totpCode: good })).status).toBe(201);
  });

  it("days over the setting, a bad name, or a session older than the login's password change are refused", async () => {
    as("L1");
    expect((await keys("POST", { name: "X", days: 91, password: PW })).status).toBe(400);
    expect((await keys("POST", { name: "X", days: 0, password: PW })).status).toBe(400);
    expect((await keys("POST", { name: " ", days: 30, password: PW })).status).toBe(400);
    as("L1", { sv: -1 });
    expect((await keys("POST", { name: "Stale", days: 30, password: PW })).status).toBe(401);
    as("L1", { ep: "not-the-epoch" });
    expect((await keys("POST", { name: "Stale", days: 30, password: PW })).status).toBe(401);
    expect((await q(`SELECT 1 FROM public.connector_keys WHERE name = 'Stale'`)).rowCount).toBe(0);
  });

  it("at most 10 active keys a person (made in parallel too)", async () => {
    as("L2");
    const have = (await q(`SELECT count(*)::int AS n FROM public.connector_keys WHERE "userId" = 'u2' AND "revokedAt" IS NULL`)).rows[0].n as number;
    const tries = await Promise.all(Array.from({ length: 12 - have }, (_, i) => keys("POST", { name: `K${i}`, days: 30, password: PW })));
    expect(tries.filter((r) => r.status === 201).length).toBe(10 - have);
    expect(tries.filter((r) => r.status === 409).length).toBe(2);
    expect((await q(`SELECT count(*)::int AS n FROM public.connector_keys WHERE "userId" = 'u2' AND "revokedAt" IS NULL`)).rows[0].n).toBe(10);
  });

  it("the connector turned off or no merge permission: no list, no new key", async () => {
    as("L1");
    await q(`UPDATE public.merge_settings SET "connectorEnabled" = false`);
    expect((await keys("GET")).status).toBe(403);
    expect((await keys("POST", { name: "Off", days: 30, password: PW })).status).toBe(403);
    await q(`UPDATE public.merge_settings SET "connectorEnabled" = true`);
    await q(`UPDATE public.users SET "groupId" = 'gview' WHERE id = 'u1'`);
    expect((await keys("GET")).status).toBe(403);
    await q(`UPDATE public.users SET "groupId" = 'gsch' WHERE id = 'u1'`);
  });
});

describe("card #1029: lists and revokes", () => {
  it("a person lists and revokes only their own keys; users:edit sees and revokes all (card #1091: in Settings; the dialog's revoke still works)", async () => {
    as("L2");
    const k2 = (await q(`SELECT id FROM public.connector_keys WHERE "userId" = 'u2' AND "revokedAt" IS NULL LIMIT 1`)).rows[0].id as string;
    as("L1");
    const mine = (await (await keys("GET")).json()).keys as { id: string; mine: boolean }[];
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((x) => x.mine)).toBe(true);
    expect((await keys("DELETE", undefined, { id: k2 })).status).toBe(404);
    expect((await q(`SELECT "revokedAt" FROM public.connector_keys WHERE id = $1`, [k2])).rows[0].revokedAt).toBeNull();
    as("LADM");
    const own = (await (await keys("GET")).json()) as { canManageAll: boolean; keys: { id: string; owner: string }[] };
    expect(own.canManageAll).toBe(false);
    expect(own.keys).toEqual([]);
    const all = (await (await adminKeys("GET")).json()) as { keys: { id: string; owner: string }[] };
    expect(new Set(all.keys.map((x) => x.owner))).toEqual(new Set(["Person One", "Person Two", "Totp Four"]));
    expect((await keys("DELETE", undefined, { id: k2 })).status).toBe(200);
    expect((await q(`SELECT "revokedAt" FROM public.connector_keys WHERE id = $1`, [k2])).rows[0].revokedAt).not.toBeNull();
  });

  it("a key made in one schedule is not listed in another, and is unknown at the other's address", async () => {
    as("L1");
    const k = await makeKey("Only in A");
    const inB = (await (await keys("GET", undefined, { sched: SB })).json()).keys as { id: string }[];
    expect(inB.find((x) => x.id === k.id)).toBeUndefined();
    expect((await ping(bearer(k.token), { sched: SB })).status).toBe(401);
    expect((await ping(bearer(k.token))).status).toBe(200);
    const kb = await makeKey("Only in B", {}, SB);
    expect((await ping(bearer(kb.token))).status).toBe(401);
    expect((await ping(bearer(kb.token), { sched: SB })).status).toBe(200);
  });
});

describe("card #1029: Test connection refuses every invalid key", () => {
  let k: { id: string; token: string };
  // A new key for each case (earlier ones revoked, so the 10-key cap never decides a case here).
  const fresh = async () => { as("L1"); await q(`UPDATE public.connector_keys SET "revokedAt" = now() WHERE "loginId" = 'L1' AND "revokedAt" IS NULL`); k = await makeKey(`R${Date.now()}`); expect((await ping(bearer(k.token))).status).toBe(200); };

  it("no key (a sign-in cookie alone), a malformed key, an unknown id, a wrong secret: 401", async () => {
    await fresh();
    expect((await ping(null, { cookie: true })).status).toBe(401);
    expect((await ping("Bearer nonsense")).status).toBe(401);
    const id = k.token.slice(4, 28), secret = k.token.slice(29);
    expect((await ping(bearer(`ysk_${"0".repeat(24)}_${secret}`))).status).toBe(401);
    const other = secret.slice(0, 42) + (secret[42] === "A" ? "B" : "A");
    expect((await ping(bearer(`ysk_${id}_${other}`))).status).toBe(401);
    expect((await ping(bearer(k.token))).status).toBe(200);
  });

  it("revoked, then expired: 401", async () => {
    await fresh();
    await q(`UPDATE public.connector_keys SET "revokedAt" = now() WHERE id = $1`, [k.id]);
    expect((await ping(bearer(k.token))).status).toBe(401);
    await fresh();
    await q(`UPDATE public.connector_keys SET "expiresAt" = now() - interval '1 second' WHERE id = $1`, [k.id]);
    expect((await ping(bearer(k.token))).status).toBe(401);
  });

  it("connector off or merge permission lost: 403 with the reason; back on: valid again", async () => {
    await fresh();
    await q(`UPDATE public.merge_settings SET "connectorEnabled" = false`);
    const off = await ping(bearer(k.token));
    expect(off.status).toBe(403);
    expect((await off.json()).error).toMatch(/turned off/);
    await q(`UPDATE public.merge_settings SET "connectorEnabled" = true`);
    await q(`UPDATE public.users SET "groupId" = 'gview' WHERE id = 'u1'`);
    expect((await ping(bearer(k.token))).status).toBe(403);
    await q(`UPDATE public.users SET "groupId" = 'gsch' WHERE id = 'u1'`);
    expect((await ping(bearer(k.token))).status).toBe(200);
  });

  it("the users row turned off: 401; on again: valid", async () => {
    await fresh();
    await q(`UPDATE public.users SET "isActive" = false WHERE id = 'u1'`);
    expect((await ping(bearer(k.token))).status).toBe(401);
    // Review #7358: an admin's list says it no longer works.
    as("LADM");
    expect((await (await adminKeys("GET")).json()).keys.find((x: { id: string }) => x.id === k.id).state).toBe("ended");
    as("L1");
    await q(`UPDATE public.users SET "isActive" = true WHERE id = 'u1'`);
    expect((await ping(bearer(k.token))).status).toBe(200);
  });

  it("review #7354: row reset to a shell → 401; another login (equal session version) attached → 401; the original relinked → valid", async () => {
    await fresh();
    await q(`UPDATE public.users SET "loginId" = NULL WHERE id = 'u1'`);
    expect((await ping(bearer(k.token))).status).toBe(401);
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "sessionVersion", "updatedAt") VALUES ('LX', 'user-5@example.com', 'Other', 0, now())`);
    await q(`UPDATE public.users SET "loginId" = 'LX' WHERE id = 'u1'`);
    expect((await ping(bearer(k.token))).status).toBe(401);
    await q(`UPDATE public.users SET "loginId" = 'L1' WHERE id = 'u1'`);
    expect((await ping(bearer(k.token))).status).toBe(200);
  });

  it("password changed / signed out everywhere (session version) and the epoch rotated: 401", async () => {
    await fresh();
    await q(`UPDATE yosched_dir.logins SET "sessionVersion" = "sessionVersion" + 1 WHERE id = 'L1'`);
    expect((await ping(bearer(k.token))).status).toBe(401);
    await fresh();
    const { ROTATE_DIR_EPOCH_SQL, newEpochValue } = await import("@/lib/directory/logins");
    await q(ROTATE_DIR_EPOCH_SQL, [newEpochValue()]);
    expect((await ping(bearer(k.token))).status).toBe(401);
    // The list says why it no longer works.
    const listed = (await (await keys("GET")).json()).keys.find((x: { id: string }) => x.id === k.id);
    expect(listed.state).toBe("ended");
  });

  it("a password that must be changed, and two-factor required but not set up: 403", async () => {
    await fresh();
    await q(`UPDATE yosched_dir.logins SET "mustChangePassword" = true WHERE id = 'L1'`);
    expect((await ping(bearer(k.token))).status).toBe(403);
    await q(`UPDATE yosched_dir.logins SET "mustChangePassword" = false WHERE id = 'L1'`);
    await q(`INSERT INTO yosched_dir.server_settings (id, "requireTotp", "updatedAt") VALUES ('default', true, now())
      ON CONFLICT (id) DO UPDATE SET "requireTotp" = true`);
    expect((await ping(bearer(k.token))).status).toBe(403);
    await q(`UPDATE yosched_dir.server_settings SET "requireTotp" = false`);
    expect((await ping(bearer(k.token))).status).toBe(200);
  });

  it("the login deleted: 401", async () => {
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "sessionVersion", "passwordHash", "updatedAt") VALUES ('LD', 'user-6@example.com', 'Gone', 0, $1, now())`, [hashSync(PW, 4)]);
    await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "updatedAt") VALUES ('ud', 'Gone', 'gsch', 'LD', now())`);
    as("LD");
    const kd = await makeKey("Doomed");
    expect((await ping(bearer(kd.token))).status).toBe(200);
    await q(`UPDATE public.users SET "loginId" = NULL WHERE id = 'ud'`);
    await q(`DELETE FROM yosched_dir.logins WHERE id = 'LD'`);
    await q(`UPDATE public.users SET "loginId" = 'LD' WHERE id = 'ud'`);
    expect((await ping(bearer(kd.token))).status).toBe(401);
  });

  it("the users row deleted (as a restore does): its keys go with it (cascade), 401", async () => {
    await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "updatedAt") VALUES ('u9', 'Nine', 'gsch', NULL, now())`);
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "sessionVersion", "passwordHash", "updatedAt") VALUES ('L9', 'user-9@example.com', 'Nine', 0, $1, now())`, [hashSync(PW, 4)]);
    await q(`UPDATE public.users SET "loginId" = 'L9' WHERE id = 'u9'`);
    as("L9");
    const k9 = await makeKey("Nine");
    await q(`DELETE FROM public.users WHERE id = 'u9'`);
    expect((await q(`SELECT 1 FROM public.connector_keys WHERE id = $1`, [k9.id])).rowCount).toBe(0);
    expect((await ping(bearer(k9.token))).status).toBe(401);
  });

  it("last used is written at most once a minute", async () => {
    await fresh();
    const t1 = (await q(`SELECT "lastUsedAt" FROM public.connector_keys WHERE id = $1`, [k.id])).rows[0].lastUsedAt as Date;
    expect(t1).not.toBeNull();
    expect((await ping(bearer(k.token))).status).toBe(200);
    expect((await q(`SELECT "lastUsedAt" FROM public.connector_keys WHERE id = $1`, [k.id])).rows[0].lastUsedAt).toEqual(t1);
  });

  it("refusals logged where a login is known never carry the secret", async () => {
    await fresh();
    st.logs.length = 0;
    await q(`UPDATE public.connector_keys SET "revokedAt" = now() WHERE id = $1`, [k.id]);
    expect((await ping(bearer(k.token))).status).toBe(401);
    expect(st.logs.length).toBe(1);
    expect(JSON.stringify(st.logs)).toContain("connector_key_revoked");
    expect(JSON.stringify(st.logs)).not.toContain(k.token.slice(29));
  });
});

describe("card #1029: backups and the rollback script", () => {
  it("a backup's catalog leaves connector keys out (credentials never travel)", async () => {
    const { readCatalog } = await import("@/lib/backup/engine");
    const db = {
      query: async <T,>(sql: string, ...p: unknown[]) => (await pg.inSchema("public", sql, p)).rows as T[],
      exec: async (sql: string, ...p: unknown[]) => (await pg.inSchema("public", sql, p)).rowCount ?? 0,
    };
    const names = (await readCatalog(db)).map((t) => t.name);
    expect(names).toContain("users");
    expect(names).not.toContain("connector_keys");
    expect((await q(`SELECT count(*)::int AS n FROM public.connector_keys`)).rows[0].n).toBeGreaterThan(0);
  });

  it("a schedule restore (the backup engine's replace) ends every key of the schedule; the backup it restores holds none", async () => {
    as("L1");
    await q(`UPDATE public.connector_keys SET "revokedAt" = now() WHERE "loginId" = 'L1' AND "revokedAt" IS NULL`);
    const k = await makeKey("Before restore");
    expect((await ping(bearer(k.token))).status).toBe(200);
    const { readCatalog, buildPayload, replaceAll, appliedMigrations } = await import("@/lib/backup/engine");
    const c = pg.newClient();
    await c.connect();
    try {
      await c.query(`SET search_path = public`);
      const db = {
        query: async <T,>(sql: string, ...p: unknown[]) => (await c.query(sql, p)).rows as T[],
        exec: async (sql: string, ...p: unknown[]) => (await c.query(sql, p)).rowCount ?? 0,
      };
      const codec = { reveal: (x: string) => x, protect: (x: string) => x };
      await c.query("BEGIN");
      const catalog = await readCatalog(db);
      const payload = await buildPayload(db, catalog, await appliedMigrations(db), codec, { appVersion: "test", createdAt: new Date().toISOString() });
      expect(Object.keys(payload.tables)).not.toContain("connector_keys");
      expect(JSON.stringify(payload)).not.toContain(k.token.slice(29));
      await replaceAll(db, catalog, payload, codec, async () => {});
      await c.query("COMMIT");
    } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { await c.end(); }
    expect((await q(`SELECT count(*)::int AS n FROM public.connector_keys`)).rows[0].n).toBe(0);
    expect((await q(`SELECT count(*)::int AS n FROM s_c2.connector_keys`)).rows[0].n).toBeGreaterThan(0);
    expect((await ping(bearer(k.token))).status).toBe(401);
  });

  it("scripts/connector-rollback.sql empties the keys of every schedule (twice is safe; a schema without the table is skipped)", async () => {
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    const sql = readFileSync(path.resolve(__dirname, "../../../scripts/connector-rollback.sql"), "utf8");
    await q(`CREATE SCHEMA s_bare`);
    await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt")
      SELECT 'cschedbare000000000000c29', "companyId", 'bare', 'Bare', 's_bare', 'ready', now() FROM yosched_dir.schedules WHERE id = $1`, [SA]);
    expect((await q(`SELECT count(*)::int AS n FROM s_c2.connector_keys`)).rows[0].n).toBeGreaterThan(0);
    await q(sql);
    await q(sql);
    for (const s of ["public", "s_c2"]) expect((await q(`SELECT count(*)::int AS n FROM ${s}.connector_keys`)).rows[0].n, s).toBe(0);
    expect((await q(`SELECT count(*)::int AS n FROM public.users`)).rows[0].n).toBeGreaterThan(0);
  });
});
