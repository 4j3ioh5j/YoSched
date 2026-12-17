import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { NextResponse } from "next/server";
import { hashSync } from "bcryptjs";
import ExcelJS from "exceljs";
import { zipSync, strToU8 } from "fflate";
import { createHash } from "node:crypto";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #1029 S2 ("Send to YoSched") on a REAL Postgres (a private embedded server; never the live one). The
// macro's POST /api/connector/file takes a connector key only; the dialog's GET /api/schedule/merge/sent-file
// takes the sign-in cookie (mocked to the signed-in login, as getSession reads it). Every hostile path in the
// approved plan (r2, #7366), including review #7364's reset → reattach.

const st = vi.hoisted(() => {
  process.env.TOTP_ENCRYPTION_KEY = "cd".repeat(32);
  return { who: { loginId: "L1" }, limited: new Set<string>() };
});
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: (key: string) => (st.limited.has(key) ? { allowed: false, retryAfterMs: 1000 } : { allowed: true, retryAfterMs: 0 }) }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/login-log", () => ({ logLogin: async () => {} }));
vi.mock("@/lib/auth-guard", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth-guard")>()),
  getSession: async () => {
    const { currentScheduleRef } = await import("@/lib/schedule-context");
    const { getEpoch } = await import("@/lib/auth-epoch");
    const s = currentScheduleRef()!.schemaName;
    const u = (await pg.admin.query(`SELECT u.id, u."staffId", g.permissions FROM ${s}.users u JOIN ${s}.groups g ON g.id = u."groupId" WHERE u."loginId" = $1 AND u."isActive"`, [st.who.loginId])).rows[0];
    if (!u) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }), session: null };
    const sv = (await pg.admin.query(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [st.who.loginId])).rows[0].sessionVersion as number;
    return { error: null, userId: u.id, loginId: st.who.loginId, permissions: u.permissions, staffId: u.staffId, actor: { loginId: st.who.loginId, sv, ep: await getEpoch() } };
  },
}));

let pg: TestPg;
let SA: string;
const SB = "cschedb00000000000000c29f";
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const PW = "pw-connector-1029-s2";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const as = (loginId: string) => { st.who = { loginId }; };
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

async function inSchedule<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  return runInScheduleId(id, fn);
}
async function makeKey(sched?: string): Promise<{ id: string; token: string }> {
  const r = await import("@/app/api/schedule/merge/connector-keys/route");
  const req = new Request("http://x/yosched/a/b/api/schedule/merge/connector-keys", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Office PC", days: 30, password: PW }) });
  const res = await inSchedule(sched ?? SA, () => r.POST(req));
  expect(res.status, await res.clone().text()).toBe(201);
  return res.json();
}

/** A body that records whether anyone read it (the checks before the body must not). */
function tracked(bytes: Uint8Array): { stream: ReadableStream<Uint8Array>; read: () => boolean } {
  let pulled = false;
  return {
    // highWaterMark 0: the stream pulls only when someone reads (the default fills its queue at once).
    stream: new ReadableStream<Uint8Array>({ pull(c) { pulled = true; c.enqueue(bytes); c.close(); } }, { highWaterMark: 0 }),
    read: () => pulled,
  };
}
type SendOpts = { sched?: string; type?: string | null; name?: string | null; auth?: string | null; length?: string; body?: BodyInit | null; cookie?: boolean };
async function send(token: string | null, bytes: Uint8Array | null, o: SendOpts = {}): Promise<Response> {
  const { POST } = await import("@/app/api/connector/file/route");
  const h: Record<string, string> = {};
  const auth = o.auth !== undefined ? o.auth : token ? `Bearer ${token}` : null;
  if (auth) h.authorization = auth;
  if (o.type !== null) h["content-type"] = o.type ?? XLSX;
  if (o.name !== null) h["x-yosched-file-name"] = o.name ?? encodeURIComponent("Rota 2027.xlsm");
  if (o.length) h["content-length"] = o.length;
  if (o.cookie) h.cookie = "authjs.session-token=abc";
  const body = o.body !== undefined ? o.body : bytes ? new Blob([bytes as Uint8Array<ArrayBuffer>]) : null;
  const req = new Request("http://x/yosched/a/b/api/connector/file", { method: "POST", headers: h, body, duplex: "half" } as RequestInit);
  return inSchedule(o.sched ?? SA, () => POST(req));
}
async function sentFile(meta: boolean, sched?: string): Promise<Response> {
  const { GET } = await import("@/app/api/schedule/merge/sent-file/route");
  return inSchedule(sched ?? SA, () => GET(new Request(`http://x/yosched/a/b/api/schedule/merge/sent-file${meta ? "?meta=1" : ""}`)));
}
const meta = async (sched?: string) => (await sentFile(true, sched)).json();
const rowOf = async (userId: string, schema = "public") => (await q(`SELECT * FROM ${schema}.connector_files WHERE "userId" = $1`, [userId])).rows[0] ?? null;

async function workbook(sheets = 1, text = "Rota"): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  for (let i = 0; i < sheets; i++) wb.addWorksheet(`Sheet${i + 1}`).getCell("A1").value = `${text} ${i}`;
  return new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}

let A: Uint8Array;
let kA: { id: string; token: string };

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
    ('LB', 'user-4@example.com', 'Person Bee', 0, $1, now())`, [hash]);
  for (const s of ["public", "s_c2"]) {
    await q(`INSERT INTO ${s}.groups (id, name, permissions, "updatedAt") VALUES ('gsch', 'Scheduler', ARRAY['schedule:edit'], now()),
      ('gadm', 'Admin', ARRAY['schedule:edit','users:edit','users:view'], now()), ('gview', 'Viewer', ARRAY[]::text[], now())`);
    await q(`INSERT INTO ${s}.merge_settings (id, "connectorEnabled", "updatedAt") VALUES ('default', true, now())`);
  }
  await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "updatedAt") VALUES ('u1', 'Person One', 'gsch', 'L1', now()),
    ('u2', 'Person Two', 'gsch', 'L2', now()), ('uadm', 'Admin Three', 'gadm', 'LADM', now()), ('ub', 'Person Bee', 'gsch', 'LB', now())`);
  await q(`INSERT INTO s_c2.users (id, name, "groupId", "loginId", "updatedAt") VALUES ('v1', 'Person One', 'gsch', 'L1', now())`);
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  A = await workbook(2);
  as("L1");
  kA = await makeKey();
}, 240_000);

afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 180_000);

describe("card #1029 S2: sending a workbook", () => {
  it("stored as the person's one sent workbook; the dialog's meta and bytes are exactly it", async () => {
    as("L1");
    const r = await send(kA.token, A);
    expect(r.status, await r.clone().text()).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const b = await r.json();
    expect(b).toMatchObject({ ok: true, schedule: "First Schedule", name: "Rota 2027.xlsx", size: A.length, sheets: 2, hours: 24 });
    expect(Date.parse(b.expiresAt) - Date.parse(b.sentAt)).toBe(24 * 3_600_000);
    const row = await rowOf("u1");
    expect(row).toMatchObject({ keyId: kA.id, fileName: "Rota 2027.xlsx", size: A.length, sha256: sha(A) });
    const m = await meta();
    expect(m).toMatchObject({ name: "Rota 2027.xlsx", size: A.length, sha256: sha(A), sentAt: b.sentAt, expiresAt: b.expiresAt });
    const g = await sentFile(false);
    expect(g.status).toBe(200);
    expect(g.headers.get("content-type")).toBe(XLSX);
    expect(g.headers.get("x-yosched-sha256")).toBe(sha(A));
    expect(g.headers.get("cache-control")).toBe("no-store");
    expect(decodeURIComponent(g.headers.get("x-yosched-file-name")!)).toBe("Rota 2027.xlsx");
    expect(new Uint8Array(await g.arrayBuffer())).toEqual(A);
  });

  it("a second send replaces the first (one row, the second's bytes and name)", async () => {
    as("L1");
    const B = await workbook(1, "Second");
    expect((await send(kA.token, B, { name: encodeURIComponent("Équipe.xlsx") })).status).toBe(200);
    expect((await q(`SELECT count(*)::int AS n FROM public.connector_files WHERE "userId" = 'u1'`)).rows[0].n).toBe(1);
    expect(await meta()).toMatchObject({ name: "Équipe.xlsx", sha256: sha(B) });
  });

  it("two sends at once leave one whole row from one of them", async () => {
    as("L1");
    const X = await workbook(1, "X");
    const Y = await workbook(3, "Y");
    const [rx, ry] = await Promise.all([send(kA.token, X, { name: "x.xlsx" }), send(kA.token, Y, { name: "y.xlsx" })]);
    expect([rx.status, ry.status]).toEqual([200, 200]);
    const row = await rowOf("u1");
    const bytes = new Uint8Array(row.bytes);
    expect(row.sha256).toBe(sha(bytes));
    expect(row.size).toBe(bytes.length);
    expect(row.fileName).toBe(row.sha256 === sha(X) ? "x.xlsx" : "y.xlsx");
    expect([sha(X), sha(Y)]).toContain(row.sha256);
  });
});

describe("card #1029 S2: refused before the body is read", () => {
  async function refusedUnread(o: SendOpts & { token?: string | null }, status: number) {
    const before = await rowOf("u1");
    const t = tracked(A);
    const r = await send(o.token === undefined ? kA.token : o.token, null, { ...o, body: t.stream });
    expect(r.status, await r.clone().text()).toBe(status);
    expect(t.read(), "the body was read").toBe(false);
    expect(await rowOf("u1")).toEqual(before);
  }
  it("the tracker itself: a body that is read is seen as read (the checks below would pass vacuously otherwise)", async () => {
    const t = tracked(A);
    const r = await send(kA.token, null, { body: t.stream });
    expect(r.status).toBe(200);
    expect(t.read()).toBe(true);
  });
  it("no key, a bad key, or only the sign-in cookie → 401", async () => {
    await refusedUnread({ token: null }, 401);
    await refusedUnread({ token: null, cookie: true }, 401);
    await refusedUnread({ token: `ysk_${kA.id}_${"A".repeat(43)}` }, 401);
  });
  it("the connector off, or the person may no longer merge → 403", async () => {
    await q(`UPDATE public.merge_settings SET "connectorEnabled" = false`);
    try { await refusedUnread({}, 403); } finally { await q(`UPDATE public.merge_settings SET "connectorEnabled" = true`); }
    await q(`UPDATE public.users SET "groupId" = 'gview' WHERE id = 'u1'`);
    try { await refusedUnread({}, 403); } finally { await q(`UPDATE public.users SET "groupId" = 'gsch' WHERE id = 'u1'`); }
  });
  it("too many sends a minute → 429", async () => {
    st.limited.add(`connector-send:${kA.id}`);
    try { await refusedUnread({}, 429); } finally { st.limited.delete(`connector-send:${kA.id}`); }
  });
  it("not a workbook's content type → 415", async () => {
    await refusedUnread({ type: "text/csv" }, 415);
    await refusedUnread({ type: null }, 415);
    await refusedUnread({ type: "multipart/form-data; boundary=x" }, 415);
  });
  it("a declared size over the File merge limit → 413", async () => {
    await q(`UPDATE public.merge_settings SET "maxUploadMb" = 1`);
    try { await refusedUnread({ length: String(1024 * 1024 + 1) }, 413); } finally { await q(`UPDATE public.merge_settings SET "maxUploadMb" = 10`); }
  });
});

describe("card #1029 S2: refused after reading, nothing stored", () => {
  async function refusedStored(body: Uint8Array | null, status: number, o: SendOpts = {}) {
    const before = await rowOf("u1");
    const r = await send(kA.token, body, o);
    expect(r.status, await r.clone().text()).toBe(status);
    expect(await rowOf("u1")).toEqual(before);
    return r.json();
  }
  it("a body over the limit while it streams (no declared size) → 413", async () => {
    await q(`UPDATE public.merge_settings SET "maxUploadMb" = 1`);
    try {
      const big = new Uint8Array(1024 * 1024 + 10);
      big.set([0x50, 0x4b, 0x03, 0x04]);
      const chunks = [big.slice(0, 600_000), big.slice(600_000)];
      const stream = new ReadableStream<Uint8Array>({ pull(c) { const n = chunks.shift(); if (n) c.enqueue(n); else c.close(); } });
      await refusedStored(null, 413, { body: stream });
    } finally { await q(`UPDATE public.merge_settings SET "maxUploadMb" = 10`); }
  });
  it("an empty body → 400", async () => {
    await refusedStored(new Uint8Array(0), 400);
  });
  it("CSV text (not a zip) → 415", async () => {
    await refusedStored(strToU8("Name,1,2\nPN,D,N\n"), 415);
  });
  it("a workbook with macros → 422 with the merge engine's own text", async () => {
    const withMacro = zipSync({ "[Content_Types].xml": strToU8("<x/>"), "xl/vbaProject.bin": new Uint8Array(10) });
    const b = await refusedStored(withMacro, 422);
    expect(b).toMatchObject({ code: "macros", error: "Workbooks with macros can't be imported. Save it as an .xlsx without macros." });
  });
  it("a broken zip → 422", async () => {
    const broken = new Uint8Array(200);
    broken.set([0x50, 0x4b, 0x03, 0x04]);
    expect(await refusedStored(broken, 422)).toMatchObject({ code: "corrupt" });
  });
  it("more sheets than Settings allow → 422", async () => {
    await q(`UPDATE public.merge_settings SET "maxSheets" = 1`);
    try { expect(await refusedStored(await workbook(2), 422)).toMatchObject({ code: "too-many-sheets" }); } finally { await q(`UPDATE public.merge_settings SET "maxSheets" = 60`); }
  });
});

describe("card #1029 S2: who gets it, and for how long", () => {
  async function fresh() {
    as("L1");
    await q(`UPDATE public.connector_keys SET "revokedAt" = now() WHERE "loginId" = 'L1' AND "revokedAt" IS NULL`);
    kA = await makeKey();
    expect((await send(kA.token, A)).status).toBe(200);
  }
  const none = async () => {
    expect(await meta()).toEqual({ none: true });
    const g = await sentFile(false);
    expect(g.status).toBe(404);
    expect((await g.json()).error).toMatch(/Nothing sent from your spreadsheet/);
  };

  it("past its hours: not offered, not served, swept; a shorter setting applies at read time", async () => {
    await fresh();
    await q(`UPDATE public.connector_files SET "sentAt" = now() - interval '25 hours' WHERE "userId" = 'u1'`);
    await none();
    expect(await rowOf("u1")).toBeNull();
    await fresh();
    await q(`UPDATE public.connector_files SET "sentAt" = now() - interval '2 hours' WHERE "userId" = 'u1'`);
    expect((await meta()).name).toBe("Rota 2027.xlsx");
    await q(`UPDATE public.merge_settings SET "connectorFileHours" = 1`);
    try { await none(); } finally { await q(`UPDATE public.merge_settings SET "connectorFileHours" = 24`); }
  });

  it("its key revoked after the send: not offered, not served, swept", async () => {
    await fresh();
    await q(`UPDATE public.connector_keys SET "revokedAt" = now() WHERE id = $1`, [kA.id]);
    await none();
    expect(await rowOf("u1")).toBeNull();
  });

  it("another person never gets it (an admin neither); a login in two schedules: not offered in the other", async () => {
    await fresh();
    for (const l of ["L2", "LADM"]) { as(l); await none(); }
    as("L1");
    expect(await meta(SB)).toEqual({ none: true });
    expect((await meta()).sha256).toBe(sha(A));
  });

  it("review #7364: the row reset and given to another login → that login never gets it, and it is swept", async () => {
    await fresh();
    // A reset leaves the row; with no call in between, relinking the same login brings it back (as S1's keys).
    await q(`UPDATE public.users SET "loginId" = NULL WHERE id = 'u1'`);
    await q(`UPDATE public.users SET "loginId" = 'L1' WHERE id = 'u1'`);
    as("L1");
    expect((await meta()).sha256).toBe(sha(A));
    // Reset, then attach login LB to the SAME row (id u1 survives; L1's key is not revoked).
    await q(`DELETE FROM public.users WHERE id = 'ub'`);
    await q(`UPDATE public.users SET "loginId" = NULL WHERE id = 'u1'`);
    await q(`UPDATE public.users SET "loginId" = 'LB' WHERE id = 'u1'`);
    as("LB");
    expect((await q(`SELECT "revokedAt" FROM public.connector_keys WHERE id = $1`, [kA.id])).rows[0].revokedAt).toBeNull();
    await none();
    expect(await rowOf("u1")).toBeNull();
    // LB's own send replaces it, and only LB gets it.
    const kB = await makeKey();
    const mine = await workbook(1, "Bee");
    expect((await send(kB.token, mine, { name: "bee.xlsx" })).status).toBe(200);
    expect(await meta()).toMatchObject({ name: "bee.xlsx", sha256: sha(mine) });
    // L1's old key can no longer send to this row (S1: the row's login is not the key's).
    expect((await send(kA.token, A)).status).toBe(401);
    // Put the row back for the tests after this one.
    await q(`DELETE FROM public.connector_files WHERE "userId" = 'u1'`);
    await q(`UPDATE public.users SET "loginId" = 'L1' WHERE id = 'u1'`);
    await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "updatedAt") VALUES ('ub', 'Person Bee', 'gsch', NULL, now())`);
  });

  it("the connector turned off hides it (kept); on again within its hours, offered again", async () => {
    await fresh();
    await q(`UPDATE public.merge_settings SET "connectorEnabled" = false`);
    try {
      await none();
      expect(await rowOf("u1")).not.toBeNull();
    } finally { await q(`UPDATE public.merge_settings SET "connectorEnabled" = true`); }
    expect((await meta()).sha256).toBe(sha(A));
  });

  it("the person may no longer merge: 403 for meta and bytes", async () => {
    await fresh();
    await q(`UPDATE public.users SET "groupId" = 'gview' WHERE id = 'u1'`);
    try {
      expect((await sentFile(true)).status).toBe(403);
      expect((await sentFile(false)).status).toBe(403);
    } finally { await q(`UPDATE public.users SET "groupId" = 'gsch' WHERE id = 'u1'`); }
  });
});

describe("card #1029 S2: backups, restore and rollback", () => {
  it("a schedule restore removes the sent workbook; the backup holds none", async () => {
    as("L1");
    await q(`UPDATE public.connector_keys SET "revokedAt" = now() WHERE "loginId" = 'L1' AND "revokedAt" IS NULL`);
    kA = await makeKey();
    expect((await send(kA.token, A)).status).toBe(200);
    // and one in the other schedule, which the restore must not touch
    const kS = await makeKey(SB);
    expect((await send(kS.token, A, { sched: SB })).status).toBe(200);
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
      expect(catalog.map((t) => t.name)).not.toContain("connector_files");
      const payload = await buildPayload(db, catalog, await appliedMigrations(db), codec, { appVersion: "test", createdAt: new Date().toISOString() });
      expect(Object.keys(payload.tables)).not.toContain("connector_files");
      await replaceAll(db, catalog, payload, codec, async () => {});
      await c.query("COMMIT");
    } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { await c.end(); }
    expect((await q(`SELECT count(*)::int AS n FROM public.connector_files`)).rows[0].n).toBe(0);
    expect((await q(`SELECT count(*)::int AS n FROM s_c2.connector_files`)).rows[0].n).toBe(1);
    expect(await meta()).toEqual({ none: true });
  });

  it("scripts/connector-rollback.sql empties connector_files in every schedule (twice is safe)", async () => {
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    const sql = readFileSync(path.resolve(__dirname, "../../../scripts/connector-rollback.sql"), "utf8");
    expect((await q(`SELECT count(*)::int AS n FROM s_c2.connector_files`)).rows[0].n).toBe(1);
    await q(sql);
    await q(sql);
    for (const s of ["public", "s_c2"]) {
      expect((await q(`SELECT count(*)::int AS n FROM ${s}.connector_files`)).rows[0].n, s).toBe(0);
      expect((await q(`SELECT count(*)::int AS n FROM ${s}.connector_keys`)).rows[0].n, s).toBe(0);
    }
  });
});
