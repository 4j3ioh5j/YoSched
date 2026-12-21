import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { NextResponse } from "next/server";
import { hashSync } from "bcryptjs";
import ExcelJS from "exceljs";
import { createHash } from "node:crypto";
import { startTestPg, type TestPg } from "./pg-harness";
import { parseList, type ListRow } from "../connector-writes";
import { readStamp, writeStamp } from "../xlsx-stamp";
import { patchXlsx } from "../xlsx-patch";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";

// Card #1029 S3 ("Get from YoSched") on a REAL Postgres (a private embedded server; never the live one). The
// browser's Prepare (sign-in cookie, mocked as getSession reads it), the macro's GET /api/connector/writes and
// POST /api/connector/confirm (a connector key only), the key's Get scope and cap, the audit, backups, restore and
// the rollback script. Every hostile path of the approved plan (§6, r2, r3: #7467).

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
const PW = "pw-connector-1029-s3";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const RANGE = { start: "2027-01-04", end: "2027-01-05" };
const SHEET = "JAN 2027";
const as = (loginId: string) => { st.who = { loginId }; };
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const count = async (sql: string, p: unknown[] = []) => Number((await q(sql, p)).rows[0].n);

async function inSchedule<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  return runInScheduleId(id, fn);
}

async function keyCall(body: Record<string, unknown>, sched?: string): Promise<Response> {
  const r = await import("@/app/api/schedule/merge/connector-keys/route");
  const req = new Request("http://x/yosched/a/b/api/schedule/merge/connector-keys", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Office PC", password: PW, ...body }) });
  return inSchedule(sched ?? SA, () => r.POST(req));
}
async function makeKey(o: { get?: boolean; days?: number; sched?: string } = {}): Promise<{ id: string; token: string; scope: string }> {
  const res = await keyCall({ days: o.days ?? (o.get ? 7 : 30), ...(o.get !== undefined ? { get: o.get } : {}) }, o.sched);
  expect(res.status, await res.clone().text()).toBe(201);
  return res.json();
}
async function keyList(): Promise<{ maxGetDays: number; keys: { id: string; scope: string }[]; audit: { keyId: string; kind: string; outcome: string; cells: number }[] }> {
  const r = await import("@/app/api/schedule/merge/connector-keys/route");
  return (await inSchedule(SA, () => r.GET())).json();
}

async function send(token: string, bytes: Uint8Array, sched?: string): Promise<Response> {
  const { POST } = await import("@/app/api/connector/file/route");
  const req = new Request("http://x/yosched/a/b/api/connector/file", {
    method: "POST", duplex: "half",
    headers: { authorization: `Bearer ${token}`, "content-type": XLSX, "x-yosched-file-name": encodeURIComponent("Rota 2027.xlsm") },
    body: new Blob([bytes as Uint8Array<ArrayBuffer>]),
  } as RequestInit);
  const res = await inSchedule(sched ?? SA, () => POST(req));
  expect(res.status, await res.clone().text()).toBe(200);
  return res;
}

/** The Export dialog's Prepare: the workbook as a form (original layout unless said), the merge file "mf". */
async function prepare(bytes: Uint8Array, o: { layout?: string; name?: string } = {}): Promise<Response> {
  const { POST } = await import("@/app/api/schedule/merge/connector-writes/route");
  const form = new FormData();
  form.set("file", new File([bytes as Uint8Array<ArrayBuffer>], o.name ?? "Shared.xlsx"));
  form.set("rangeStart", RANGE.start);
  form.set("rangeEnd", RANGE.end);
  form.set("fileId", "mf");
  form.set("layout", o.layout ?? "original");
  const req = new Request("http://x/yosched/a/b/api/schedule/merge/connector-writes", { method: "POST", body: form });
  return inSchedule(SA, () => POST(req as never));
}
async function prepared(bytes: Uint8Array): Promise<{ exportId: string; cells: number; getKey: boolean; expiresAt: string }> {
  const r = await prepare(bytes);
  expect(r.status, await r.clone().text()).toBe(200);
  expect(r.headers.get("cache-control")).toBe("no-store");
  return r.json();
}
async function writes(token: string): Promise<Response> {
  const { GET } = await import("@/app/api/connector/writes/route");
  const req = new Request("http://x/yosched/a/b/api/connector/writes", { headers: { authorization: `Bearer ${token}` } });
  return inSchedule(SA, () => GET(req));
}
async function confirm(token: string, body: unknown): Promise<Response> {
  const { POST } = await import("@/app/api/connector/confirm/route");
  const req = new Request("http://x/yosched/a/b/api/connector/confirm", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return inSchedule(SA, () => POST(req));
}

const audits = async () => (await q(`SELECT kind, outcome, "exportId", cells, "keyId" FROM public.connector_audit ORDER BY at, id`)).rows as { kind: string; outcome: string; exportId: string | null; cells: number; keyId: string }[];
const exportRow = async (id: string) => (await q(`SELECT "confirmMode", "confirmedAt" FROM public.merge_exports WHERE id = $1`, [id])).rows[0] ?? null;
const listRow = async () => (await q(`SELECT * FROM public.connector_writes WHERE "userId" = 'u1'`)).rows[0] ?? null;

/** The department's workbook: AB and CD, two days. `formulaCD4`: CD's 01-04 cell is a formula showing that text. */
async function workbook(cells: { AB4: string; CD4: string; AB5?: string; CD5?: string }, o: { formulaCD4?: boolean } = {}): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(SHEET);
  ws.addRow(["DATE", "AB", "CD"]);
  ws.addRow(["2027-01-04", cells.AB4, cells.CD4]);
  ws.addRow(["2027-01-05", cells.AB5 ?? "", cells.CD5 ?? ""]);
  if (o.formulaCD4) ws.getCell("C2").value = { formula: `"${cells.CD4}"`, result: cells.CD4 };
  return new Uint8Array(await wb.xlsx.writeBuffer());
}

/** What the macro leaves on disk after a PROVEN save: every W row written, then the stamp. */
function macroWrote(bytes: Uint8Array, rows: ListRow[], stamp: string): Uint8Array {
  const edits = rows.filter((r) => r.t === "W").map((r) => ({ sheet: r.sheet, ref: r.ref, value: r.t === "W" && r.newKind === "S" ? { kind: "text" as const, text: r.newText } : { kind: "empty" as const } }));
  const p = patchXlsx(bytes, edits);
  if (!p.ok) throw new Error(p.error);
  const w = writeStamp(p.bytes, stamp);
  if (!w.ok) throw new Error("stamp");
  return w.bytes;
}
async function review(bytes: Uint8Array) {
  const { runReview } = await import("../merge-review-run");
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SA).shared(() => inSchedule(SA, async () => {
    const r = await runReview({ fileName: "Shared.xlsx", bytes, range: RANGE, fileId: "mf", settings: { ...MERGE_SETTINGS_DEFAULTS }, user: { id: "u1", name: "Person One" } });
    if (!r.ok) throw new Error(r.error);
    return r.review as { stamp: { state: string; exportId?: string } | null };
  }));
}

let BOOK: Uint8Array;
let kGet: { id: string; token: string; scope: string };
let kSend: { id: string; token: string; scope: string };

beforeAll(async () => {
  pg = await startTestPg(["public", "s_c3"]);
  SA = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  const company = (await q(`SELECT "companyId" FROM yosched_dir.schedules WHERE id = $1`, [SA])).rows[0].companyId;
  await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ($1, $2, 'second', 'Second', 's_c3', 'ready', now())`, [SB, company]);
  const hash = hashSync(PW, 4);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "sessionVersion", "passwordHash", "updatedAt") VALUES
    ('L1', 'user-1@example.com', 'Person One', 0, $1, now()),
    ('L2', 'user-2@example.com', 'Person Two', 0, $1, now()),
    ('LB', 'user-4@example.com', 'Person Bee', 0, $1, now())`, [hash]);
  for (const s of ["public", "s_c3"]) {
    await q(`INSERT INTO ${s}.groups (id, name, permissions, "updatedAt") VALUES ('gsch', 'Scheduler', ARRAY['schedule:edit'], now()), ('gview', 'Viewer', ARRAY[]::text[], now())`);
    await q(`INSERT INTO ${s}.merge_settings (id, "connectorEnabled", "updatedAt") VALUES ('default', true, now())`);
  }
  await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "updatedAt") VALUES ('u1', 'Person One', 'gsch', 'L1', now()),
    ('u2', 'Person Two', 'gsch', 'L2', now()), ('ub', 'Person Bee', 'gsch', 'LB', now())`);
  await q(`INSERT INTO s_c3.users (id, name, "groupId", "loginId", "updatedAt") VALUES ('v1', 'Person One', 'gsch', 'L1', now())`);
  await q(`INSERT INTO public.employment_types (id, name, "updatedAt") VALUES ('et', 'Full time', now())`);
  await q(`INSERT INTO public.staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES ('s1', 'Ann Baker', 'AB', 'et', now()), ('s2', 'Cy Dunn', 'CD', 'et', now())`);
  await q(`INSERT INTO public.shift_types (id, name, code, "defaultHours", "updatedAt") VALUES ('d', 'Day', 'D', 8, now()), ('e', 'Evening', 'E', 8, now())`);
  await q(`INSERT INTO public.staff_eligible_shifts (id, "staffId", "shiftTypeId") VALUES ('el1', 's1', 'd'), ('el2', 's1', 'e'), ('el3', 's2', 'd'), ('el4', 's2', 'e')`);
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  // The file: AB D (= YoSched), CD E (YoSched: D → written), 01-05 blank (= YoSched).
  BOOK = await workbook({ AB4: "D", CD4: "E" });
  as("L1");
  kSend = await makeKey();
  kGet = await makeKey({ get: true });
}, 240_000);

afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 180_000);

beforeEach(async () => {
  as("L1");
  st.limited.clear();
  await q(`DELETE FROM public.connector_writes`);
  await q(`DELETE FROM public.connector_audit`);
  await q(`DELETE FROM public.connector_files`);
  await q(`DELETE FROM public.merge_runs`);
  await q(`DELETE FROM public.merge_imports`);
  await q(`DELETE FROM public.merge_exports`);
  await q(`DELETE FROM public.merge_baselines`);
  await q(`DELETE FROM public.merge_files`);
  await q(`DELETE FROM public.assignments`);
  await q(`INSERT INTO public.merge_files (id, name, "updatedAt") VALUES ('mf', 'Shared', now())`);
  await q(`INSERT INTO public.assignments (id, "staffId", date, "shiftTypeId", source, "updatedAt") VALUES ('a1', 's1', '2027-01-04', 'd', 'manual', now()), ('a2', 's2', '2027-01-04', 'd', 'manual', now())`);
});

describe("card #1029 S3: keys that may Get", () => {
  it("no `get` (an old-shaped body) → send only; get: true → send-get; the Get cap is its own; a non-boolean is refused", async () => {
    expect(kSend.scope).toBe("send");
    expect(kGet.scope).toBe("send-get");
    expect((await q(`SELECT scope FROM public.connector_keys WHERE id = $1`, [kSend.id])).rows[0].scope).toBe("send");
    expect((await makeKey({ get: false })).scope).toBe("send");
    const over = await keyCall({ days: 8, get: true });
    expect(over.status).toBe(400);
    expect((await over.json()).error).toMatch(/also Get lasts 1 to 7 days/);
    expect((await keyCall({ days: 30, get: "yes" })).status).toBe(400);
    await q(`UPDATE public.merge_settings SET "connectorGetKeyDays" = 3`);
    try { expect((await keyCall({ days: 4, get: true })).status).toBe(400); } finally { await q(`UPDATE public.merge_settings SET "connectorGetKeyDays" = 7`); }
    const list = await keyList();
    expect(list.maxGetDays).toBe(7);
    expect(list.keys.find((k) => k.id === kSend.id)?.scope).toBe("send");
    expect(list.keys.find((k) => k.id === kGet.id)?.scope).toBe("send-get");
    // Leave only the two keys made in beforeAll active (a person may hold a few).
    await q(`UPDATE public.connector_keys SET "revokedAt" = now() WHERE "loginId" = 'L1' AND id NOT IN ($1, $2)`, [kSend.id, kGet.id]);
  });

  it("the migration: every existing key stays send-only, and the column refuses any other scope", async () => {
    // The harness builds tables from the schema (no CHECKs): apply the migration's own constraint here.
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    const mig = readFileSync(path.resolve(__dirname, "../../../prisma/migrations/20270105000000_connector_get_1029/migration.sql"), "utf8");
    expect(mig).toContain(`ADD COLUMN     "scope" TEXT NOT NULL DEFAULT 'send';`);
    const check = mig.match(/ALTER TABLE "connector_keys" ADD CONSTRAINT "connector_keys_scope_check"[^;]*;/)![0];
    await q(check.replace('ALTER TABLE "connector_keys"', 'ALTER TABLE public."connector_keys"'));
    await expect(q(`UPDATE public.connector_keys SET scope = 'get' WHERE id = $1`, [kSend.id])).rejects.toThrow(/connector_keys_scope_check/);
  });

  it("a send-only key: 403 on /writes and /confirm, each recorded; nothing is read", async () => {
    await send(kSend.token, BOOK);
    const p = await prepared(BOOK);
    expect(p.getKey).toBe(true);
    const r = await writes(kSend.token);
    expect(r.status).toBe(403);
    expect((await r.json()).error).toMatch(/can only send/);
    expect((await confirm(kSend.token, { exportId: p.exportId })).status).toBe(403);
    expect(await audits()).toEqual([
      { kind: "get", outcome: "send-only-key", exportId: null, cells: 0, keyId: kSend.id },
      { kind: "confirm", outcome: "send-only-key", exportId: null, cells: 0, keyId: kSend.id },
    ]);
    expect((await listRow()).readAt).toBeNull();
  });

  it("the prepare's hint: no active key with Get → getKey false", async () => {
    await send(kSend.token, BOOK);
    await q(`UPDATE public.connector_keys SET "expiresAt" = now() - interval '1 minute' WHERE id = $1`, [kGet.id]);
    try { expect((await prepared(BOOK)).getKey).toBe(false); } finally { await q(`UPDATE public.connector_keys SET "expiresAt" = now() + interval '7 days' WHERE id = $1`, [kGet.id]); }
  });
});

describe("card #1029 S3: prepare, read, confirm", () => {
  it("the whole path: the list names every write with its old value and the anchors; the confirm marks the export as saved", async () => {
    await send(kGet.token, BOOK);
    const p = await prepared(BOOK);
    expect(p.cells).toBe(1);
    expect(Date.parse(p.expiresAt) - Date.now()).toBeGreaterThan(59 * 60_000);
    expect(await exportRow(p.exportId)).toMatchObject({ confirmMode: "stamp", confirmedAt: null });
    expect(await listRow()).toMatchObject({ loginId: "L1", exportId: p.exportId, sentSha256: sha(BOOK), fileName: "Rota 2027.xlsx", stamp: `v1:${p.exportId}`, cells: 1, readAt: null });

    const r = await writes(kGet.token);
    expect(r.status, await r.clone().text()).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(r.headers.get("cache-control")).toBe("no-store");
    const list = parseList(await r.text())!;
    expect(list.header).toEqual({ exportId: p.exportId, sentSha256: sha(BOOK), stamp: `v1:${p.exportId}`, fileName: "Rota 2027.xlsx" });
    expect(list.rows.filter((x) => x.t === "W")).toEqual([{ t: "W", sheet: SHEET, ref: "C2", oldKind: "S", oldRaw: "E", newKind: "S", newText: "D" }]);
    // Anchors: the header row across the columns, and the date column down to the last written row.
    expect(list.rows.filter((x) => x.t === "A").map((x) => [x.ref, x.oldRaw])).toEqual([["A1", "DATE"], ["B1", "AB"], ["C1", "CD"], ["A2", "2027-01-04"]]);
    expect((await listRow()).readAt).not.toBeNull();

    const c = await confirm(kGet.token, { exportId: p.exportId });
    expect(c.status, await c.clone().text()).toBe(200);
    expect(await c.json()).toMatchObject({ ok: true, skipped: 0 });
    expect(await exportRow(p.exportId)).toMatchObject({ confirmMode: "stamp", confirmedAt: expect.any(Date) });
    expect(await listRow()).toBeNull();
    expect(await audits()).toEqual([
      { kind: "get", outcome: "ok", exportId: p.exportId, cells: 1, keyId: kGet.id },
      { kind: "confirm", outcome: "ok", exportId: p.exportId, cells: 1, keyId: kGet.id },
    ]);
    // The Connect dialog lists them (the person's own).
    expect((await keyList()).audit.map((x) => [x.kind, x.outcome]).sort()).toEqual([["confirm", "ok"], ["get", "ok"]]);
    // Confirmed twice: refused, and recorded.
    const again = await confirm(kGet.token, { exportId: p.exportId });
    expect(again.status).toBe(409);
    expect((await audits()).at(-1)).toMatchObject({ kind: "confirm", outcome: "not-prepared" });
  }, 60_000);

  it("nothing prepared → 404; a malformed confirm → 400; each recorded", async () => {
    const r = await writes(kGet.token);
    expect(r.status).toBe(404);
    expect((await r.json()).error).toMatch(/Nothing is prepared/);
    expect((await confirm(kGet.token, "not json")).status).toBe(400);
    expect((await confirm(kGet.token, { exportId: "x".repeat(65) })).status).toBe(400);
    expect((await audits()).map((x) => x.outcome)).toEqual(["none", "bad-request", "bad-request"]);
  });

  it("expired → 410; the export still unconfirmed and the list unread", async () => {
    await send(kGet.token, BOOK);
    const p = await prepared(BOOK);
    await q(`UPDATE public.connector_writes SET "expiresAt" = now() - interval '1 minute'`);
    expect((await writes(kGet.token)).status).toBe(410);
    expect((await audits()).at(-1)).toMatchObject({ outcome: "expired" });
    expect((await listRow()).readAt).toBeNull();
    expect(await exportRow(p.exportId)).toMatchObject({ confirmedAt: null });
  });

  it("the workbook sent again since (another sha) → 409, unread", async () => {
    await send(kGet.token, BOOK);
    await prepared(BOOK);
    await send(kGet.token, await workbook({ AB4: "D", CD4: "D" }));
    const r = await writes(kGet.token);
    expect(r.status).toBe(409);
    expect((await r.json()).error).toMatch(/sent the workbook again/);
    expect((await audits()).at(-1)).toMatchObject({ outcome: "sent-again" });
    expect((await listRow()).readAt).toBeNull();
  });

  it("the export already marked as saved (Mark as saved in the browser) → 409", async () => {
    await send(kGet.token, BOOK);
    const p = await prepared(BOOK);
    await q(`UPDATE public.merge_exports SET "confirmedAt" = now() WHERE id = $1`, [p.exportId]);
    expect((await writes(kGet.token)).status).toBe(409);
    expect((await audits()).at(-1)).toMatchObject({ outcome: "already-saved" });
  });

  it("the file forgotten (its exports and the list go by cascade) → 404", async () => {
    await send(kGet.token, BOOK);
    await prepared(BOOK);
    await q(`DELETE FROM public.merge_files WHERE id = 'mf'`);
    expect(await listRow()).toBeNull();
    expect((await writes(kGet.token)).status).toBe(404);
  });

  it("another person's key never reads it; nor does a login relinked onto the same users row", async () => {
    await send(kGet.token, BOOK);
    await prepared(BOOK);
    as("L2");
    const k2 = await makeKey({ get: true });
    expect((await writes(k2.token)).status).toBe(404);
    // Row u1 reset and given to LB: LB's key acts as users row u1, but the list is bound to login L1.
    as("LB");
    await q(`DELETE FROM public.users WHERE id = 'ub'`);
    await q(`UPDATE public.users SET "loginId" = NULL WHERE id = 'u1'`);
    await q(`UPDATE public.users SET "loginId" = 'LB' WHERE id = 'u1'`);
    try {
      const kB = await makeKey({ get: true });
      expect((await writes(kB.token)).status).toBe(404);
      expect((await listRow()).readAt).toBeNull();
    } finally {
      await q(`UPDATE public.users SET "loginId" = 'L1' WHERE id = 'u1'`);
      await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "updatedAt") VALUES ('ub', 'Person Bee', 'gsch', 'LB', now())`);
    }
  });

  it("review #7470: a prepare that replaced the list after the early check: the check under the locks refuses, and the claim rolls back", async () => {
    await send(kGet.token, BOOK);
    const p1 = await prepared(BOOK);
    expect((await writes(kGet.token)).status).toBe(200);
    // What a prepare racing the confirm leaves: the list now names another export (p1 was read, so it stays).
    const p2 = await prepared(BOOK);
    expect(await exportRow(p1.exportId)).toMatchObject({ confirmedAt: null });
    const { confirmExport } = await import("../merge-confirm");
    const { confirmBindingHook } = await import("../connector-get");
    const s = { keyId: kGet.id, keyName: "Office PC", userId: "u1", loginId: "L1", userName: "Person One", scope: "send-get" } as import("../connector-auth").ConnectorSession;
    const { gateFor } = await import("@/lib/write-gate");
    // confirmExport called as the route calls it, AFTER the route's early check would have passed (p1 was the list).
    await expect(gateFor(SA).shared(() => inSchedule(SA, () =>
      confirmExport(p1.exportId, { id: "u1", name: "Person One" }, { auto: true, bind: confirmBindingHook(s, p1.exportId, new Date()) }))))
      .rejects.toMatchObject({ status: 409, outcome: "not-prepared" });
    expect(await exportRow(p1.exportId)).toMatchObject({ confirmedAt: null });
    expect(await count(`SELECT count(*) n FROM public.merge_runs WHERE direction = 'confirm-export'`)).toBe(0);
    expect((await listRow()).exportId).toBe(p2.exportId);
    // The same hook with the list it names: confirmed, forgotten and recorded together.
    expect((await writes(kGet.token)).status).toBe(200);
    const r = await gateFor(SA).shared(() => inSchedule(SA, () =>
      confirmExport(p2.exportId, { id: "u1", name: "Person One" }, { auto: true, bind: confirmBindingHook(s, p2.exportId, new Date()) })));
    expect(r.ok).toBe(true);
    expect(await listRow()).toBeNull();
    expect((await audits()).at(-1)).toMatchObject({ kind: "confirm", outcome: "ok", exportId: p2.exportId, cells: 1 });
  }, 60_000);

  it("review #7470: the ok audit row commits with the confirm: when it can't be written, nothing is confirmed and the list stays", async () => {
    await send(kGet.token, BOOK);
    const p = await prepared(BOOK);
    expect((await writes(kGet.token)).status).toBe(200);
    await q(`CREATE FUNCTION public.audit_down_7470() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN IF NEW.outcome = 'ok' THEN RAISE EXCEPTION 'audit down'; END IF; RETURN NEW; END $f$`);
    await q(`CREATE TRIGGER audit_down_7470 BEFORE INSERT ON public.connector_audit FOR EACH ROW EXECUTE FUNCTION public.audit_down_7470()`);
    let failed: unknown;
    try {
      failed = await confirm(kGet.token, { exportId: p.exportId }).then((res) => res.status, (e: unknown) => e);
    } finally {
      await q(`DROP TRIGGER audit_down_7470 ON public.connector_audit`);
      await q(`DROP FUNCTION public.audit_down_7470()`);
    }
    // Not an answer of success: a thrown error (or a 5xx), never 200.
    expect(failed === 200 || (typeof failed === "number" && failed < 500)).toBe(false);
    expect(await exportRow(p.exportId)).toMatchObject({ confirmedAt: null });
    expect(await count(`SELECT count(*) n FROM public.merge_runs WHERE direction = 'confirm-export'`)).toBe(0);
    expect(await listRow()).toMatchObject({ exportId: p.exportId, readAt: expect.any(Date) });
    // The audit works again: the macro's retry confirms, forgets and records it.
    const c = await confirm(kGet.token, { exportId: p.exportId });
    expect(c.status, await c.clone().text()).toBe(200);
    expect(await exportRow(p.exportId)).toMatchObject({ confirmedAt: expect.any(Date) });
    expect(await listRow()).toBeNull();
    expect((await audits()).at(-1)).toMatchObject({ kind: "confirm", outcome: "ok", exportId: p.exportId });
  }, 60_000);

  it("confirm before any read → refused; of another export id → refused; neither confirms anything", async () => {
    await send(kGet.token, BOOK);
    const p = await prepared(BOOK);
    const r = await confirm(kGet.token, { exportId: p.exportId });
    expect(r.status).toBe(409);
    expect((await audits()).at(-1)).toMatchObject({ kind: "confirm", outcome: "not-read", exportId: p.exportId });
    expect((await writes(kGet.token)).status).toBe(200);
    expect((await confirm(kGet.token, { exportId: "someOtherExport" })).status).toBe(409);
    expect(await exportRow(p.exportId)).toMatchObject({ confirmedAt: null });
  });

  it("past the confirm grace: the list is swept and the confirm refused; a READ list leaves its export", async () => {
    await send(kGet.token, BOOK);
    const p = await prepared(BOOK);
    expect((await writes(kGet.token)).status).toBe(200);
    await q(`UPDATE public.connector_writes SET "expiresAt" = now() - interval '31 minutes'`);
    const r = await confirm(kGet.token, { exportId: p.exportId });
    expect([409, 410]).toContain(r.status);
    expect(await listRow()).toBeNull();
    expect(await exportRow(p.exportId)).toMatchObject({ confirmMode: "stamp", confirmedAt: null });
  });

  it("within the grace (expired 20 minutes ago, read): the confirm still goes through", async () => {
    await send(kGet.token, BOOK);
    const p = await prepared(BOOK);
    expect((await writes(kGet.token)).status).toBe(200);
    await q(`UPDATE public.connector_writes SET "expiresAt" = now() - interval '20 minutes'`);
    expect((await confirm(kGet.token, { exportId: p.exportId })).status).toBe(200);
  });

  it("an UNREAD list past its grace is swept with its export (no file carries that stamp)", async () => {
    await send(kGet.token, BOOK);
    const p = await prepared(BOOK);
    await q(`UPDATE public.connector_writes SET "expiresAt" = now() - interval '31 minutes'`);
    expect((await writes(kGet.token)).status).toBe(404);
    expect(await exportRow(p.exportId)).toBeNull();
  });
});

describe("card #1029 S3: a newer prepare replaces the list", () => {
  it("never read: the old export is deleted", async () => {
    await send(kGet.token, BOOK);
    const a = await prepared(BOOK);
    const b = await prepared(BOOK);
    expect(b.exportId).not.toBe(a.exportId);
    expect(await exportRow(a.exportId)).toBeNull();
    expect((await listRow()).exportId).toBe(b.exportId);
    expect(await count(`SELECT count(*) AS n FROM public.connector_writes`)).toBe(1);
  });

  it("read: the old export stays (the workbook may hold its stamp), and its confirm is refused", async () => {
    await send(kGet.token, BOOK);
    const a = await prepared(BOOK);
    expect((await writes(kGet.token)).status).toBe(200);
    const b = await prepared(BOOK);
    expect(await exportRow(a.exportId)).toMatchObject({ confirmMode: "stamp", confirmedAt: null });
    expect((await listRow()).exportId).toBe(b.exportId);
    const r = await confirm(kGet.token, { exportId: a.exportId });
    expect(r.status).toBe(409);
    expect(await exportRow(a.exportId)).toMatchObject({ confirmedAt: null });
  });

  it("two prepares at once leave one list, and its export exists (card #1092: six rounds, from no list each time)", async () => {
    await send(kGet.token, BOOK);
    for (let round = 0; round < 6; round++) {
      // Card #1092: the race was with NO list yet (nothing to lock): start each round from there.
      await q(`DELETE FROM public.connector_writes`);
      await q(`DELETE FROM public.merge_exports`);
      const rs = await Promise.all([prepare(BOOK), prepare(BOOK)]);
      expect(rs.map((r) => r.status).filter((s) => s === 200).length, `round ${round}`).toBeGreaterThanOrEqual(1);
      const row = await listRow();
      expect(await exportRow(row.exportId), `round ${round}`).not.toBeNull();
      expect(await count(`SELECT count(*) AS n FROM public.merge_exports WHERE "confirmedAt" IS NULL`), `round ${round}`).toBe(1);
    }
  }, 120_000);

  it("card #1092: a prepare waits for the person's Get-list lock before it records anything", async () => {
    await send(kGet.token, BOOK);
    // Hold the lock on another connection, exactly as advisoryXactLock takes it (namespace connector-get-list, key the user).
    const c = pg.newClient();
    await c.connect();
    try {
      await c.query(`SET search_path = public`);
      await c.query("BEGIN");
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':' || $1::text || ':' || $2::text, 0))`, ["connector-get-list", "u1"]);
      const p = prepare(BOOK);
      let settled = false;
      void p.then(() => { settled = true; }, () => { settled = true; });
      // Review #7902: proof from Postgres, not a timer. The prepare's backend is WAITING on an advisory lock (a
      // lock not granted), and while it waits it holds no write lock on merge_exports, so it has recorded nothing.
      let waiter: number | null = null;
      for (let i = 0; i < 200 && waiter === null && !settled; i++) {
        const w = (await q(`SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`)).rows[0];
        if (w) waiter = Number(w.pid); else await new Promise((r) => setTimeout(r, 50));
      }
      expect(settled, "the prepare finished while the lock was held").toBe(false);
      expect(waiter, "no backend waits on the advisory lock").not.toBeNull();
      expect(Number((await q(`SELECT count(*) AS n FROM pg_locks l JOIN pg_class k ON k.oid = l.relation
        WHERE l.pid = $1 AND k.relname IN ('merge_exports', 'merge_export_cells', 'connector_writes') AND l.mode <> 'AccessShareLock'`, [waiter])).rows[0].n)).toBe(0);
      expect(await count(`SELECT count(*) AS n FROM public.merge_exports`)).toBe(0);
      await c.query("COMMIT");
      const r = await p;
      expect(r.status).toBe(200);
      expect((await listRow()).exportId).toBe((await r.json()).exportId);
      expect(await count(`SELECT count(*) AS n FROM public.merge_exports WHERE "confirmedAt" IS NULL`)).toBe(1);
    } finally {
      await c.query("ROLLBACK").catch(() => {}); // already committed on the happy path
      await c.end();
    }
  }, 60_000);
});

describe("card #1029 S3: what prepare refuses", () => {
  it("nothing sent → 409", async () => {
    const r = await prepare(BOOK);
    expect(r.status).toBe(409);
    expect((await r.json()).error).toMatch(/Nothing sent from your spreadsheet/);
    expect(await count(`SELECT count(*) AS n FROM public.merge_exports`)).toBe(0);
  });
  it("the sent workbook expired → 409", async () => {
    await send(kGet.token, BOOK);
    await q(`UPDATE public.connector_files SET "sentAt" = now() - interval '25 hours'`);
    expect((await prepare(BOOK)).status).toBe(409);
  });
  it("another workbook than the one sent (or a CSV) → 409, nothing recorded", async () => {
    await send(kGet.token, BOOK);
    const r = await prepare(await workbook({ AB4: "D", CD4: "D" }));
    expect(r.status).toBe(409);
    expect((await r.json()).error).toMatch(/not the workbook your spreadsheet last sent/);
    expect((await prepare(new TextEncoder().encode("DATE,AB,CD\n2027-01-04,D,E\n"), { name: "Shared.csv" })).status).toBe(409);
    expect(await count(`SELECT count(*) AS n FROM public.merge_exports`)).toBe(0);
  });
  it("YoSched's own layout → 400", async () => {
    await send(kGet.token, BOOK);
    expect((await prepare(BOOK, { layout: "yosched" })).status).toBe(400);
    expect(await count(`SELECT count(*) AS n FROM public.merge_exports`)).toBe(0);
  });
  it("a target cell holding a formula → 400 naming it; nothing recorded", async () => {
    const f = await workbook({ AB4: "D", CD4: "E" }, { formulaCD4: true });
    await send(kGet.token, f);
    const r = await prepare(f);
    expect(r.status).toBe(400);
    // The export itself never overwrites a formula; the list's own check (buildList) is the second line.
    expect((await r.json()).error).toMatch(/JAN 2027" C2 holds a formula/);
    expect(await count(`SELECT count(*) AS n FROM public.merge_exports`)).toBe(0);
    expect(await listRow()).toBeNull();
  });
  it("the list's hook failing rolls back the export record too (neither exists without the other)", async () => {
    await send(kGet.token, BOOK);
    const { runExport } = await import("../merge-export-run");
    const { recordExport } = await import("../merge-export-record");
    const id = crypto.randomUUID();
    const { gateFor } = await import("@/lib/write-gate");
    await gateFor(SA).shared(() => inSchedule(SA, async () => {
      const r = await runExport({ fileName: "Shared.xlsx", bytes: BOOK, range: RANGE, settings: { ...MERGE_SETTINGS_DEFAULTS }, fileId: "mf", layout: "original", stampId: id, user: { id: "u1", name: "Person One" } });
      if (!r.ok) throw new Error(r.error);
      await expect(recordExport(r, RANGE, 30, async () => { throw new Error("hook failed"); })).rejects.toThrow(/hook failed/);
    }));
    expect(await exportRow(id)).toBeNull();
  });
});

describe("card #1029 S3: review #7464, the stamp only on disk after a proven save", () => {
  it("a canceled save (the macro rolls back): the next Send carries no new stamp, and the import leaves the export unconfirmed", async () => {
    await send(kGet.token, BOOK);
    const p = await prepared(BOOK);
    expect((await writes(kGet.token)).status).toBe(200);
    // Rolled back in memory: the workbook is the sent state again; SaveCopyAs sends exactly that.
    await send(kGet.token, BOOK);
    expect(readStamp(BOOK)).toBeNull();
    const rv = await review(BOOK);
    expect(rv.stamp?.state ?? null).not.toBe("confirmed");
    expect(await exportRow(p.exportId)).toMatchObject({ confirmMode: "stamp", confirmedAt: null });
  }, 60_000);

  it("the converse: a proven save whose confirm never arrived → the next Send + import confirms it by its stamp", async () => {
    await send(kGet.token, BOOK);
    const p = await prepared(BOOK);
    const r = await writes(kGet.token);
    const list = parseList(await r.text())!;
    const saved = macroWrote(BOOK, list.rows, list.header.stamp);
    expect(readStamp(saved)).toEqual({ exportId: p.exportId });
    await send(kGet.token, saved);
    const rv = await review(saved);
    expect(rv.stamp).toMatchObject({ state: "confirmed", exportId: p.exportId });
    expect(await exportRow(p.exportId)).toMatchObject({ confirmedAt: expect.any(Date) });
  }, 60_000);
});

describe("card #1029 S3: the audit", () => {
  it("bounded per person: past 2,000 rows and older than 365 days go on insert; another person's rows stay", async () => {
    await q(`INSERT INTO public.connector_audit (id, at, "keyId", "keyName", "userId", "loginId", "userName", kind, cells, outcome)
      SELECT 'old' || g, now() - interval '400 days', 'k', 'K', 'u1', 'L1', 'P', 'get', 0, 'ok' FROM generate_series(1, 3) g`);
    await q(`INSERT INTO public.connector_audit (id, at, "keyId", "keyName", "userId", "loginId", "userName", kind, cells, outcome)
      SELECT 'n' || g, now() - (g || ' seconds')::interval, 'k', 'K', 'u1', 'L1', 'P', 'get', 0, 'ok' FROM generate_series(1, 2005) g`);
    await q(`INSERT INTO public.connector_audit (id, at, "keyId", "keyName", "userId", "loginId", "userName", kind, cells, outcome)
      SELECT 'o' || g, now() - interval '400 days', 'k', 'K', 'u2', 'L2', 'P', 'get', 0, 'ok' FROM generate_series(1, 2) g`);
    expect((await writes(kGet.token)).status).toBe(404);
    expect(await count(`SELECT count(*) AS n FROM public.connector_audit WHERE "userId" = 'u1'`)).toBe(2000);
    expect(await count(`SELECT count(*) AS n FROM public.connector_audit WHERE "userId" = 'u1' AND id LIKE 'old%'`)).toBe(0);
    // The newest one (this call's) is kept; the oldest of the recent ones went.
    expect(await count(`SELECT count(*) AS n FROM public.connector_audit WHERE "userId" = 'u1' AND outcome = 'none'`)).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM public.connector_audit WHERE id = 'n2005'`)).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM public.connector_audit WHERE "userId" = 'u2'`)).toBe(2);
  });

  it("no row holds a secret (the token, its hash)", async () => {
    await send(kGet.token, BOOK);
    await prepared(BOOK);
    expect((await writes(kGet.token)).status).toBe(200);
    expect((await writes(kSend.token)).status).toBe(403);
    const all = JSON.stringify((await q(`SELECT * FROM public.connector_audit`)).rows);
    const hashes = (await q(`SELECT "secretHash" FROM public.connector_keys`)).rows.map((r) => r.secretHash as string);
    for (const t of [kGet.token, kSend.token, kGet.token.split("_").at(-1)!, ...hashes]) expect(all).not.toContain(t);
  });

  it("too many calls a minute → 429, recorded", async () => {
    st.limited.add(`connector-get:${kGet.id}`);
    expect((await writes(kGet.token)).status).toBe(429);
    expect((await audits()).at(-1)).toMatchObject({ kind: "get", outcome: "rate" });
  });
});

describe("card #1029 S3: backups, restore and rollback", () => {
  it("a backup carries neither table; a restore deletes the lists and keeps the audit (shown even with its key gone)", async () => {
    await send(kGet.token, BOOK);
    await prepared(BOOK);
    expect((await writes(kGet.token)).status).toBe(200);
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
      expect(catalog.map((t) => t.name)).not.toContain("connector_writes");
      expect(catalog.map((t) => t.name)).not.toContain("connector_audit");
      const payload = await buildPayload(db, catalog, await appliedMigrations(db), codec, { appVersion: "test", createdAt: new Date().toISOString() });
      expect(Object.keys(payload.tables)).not.toContain("connector_writes");
      expect(Object.keys(payload.tables)).not.toContain("connector_audit");
      await replaceAll(db, catalog, payload, codec, async () => {});
      await c.query("COMMIT");
    } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { await c.end(); }
    expect(await count(`SELECT count(*) AS n FROM public.connector_writes`)).toBe(0);
    expect(await audits()).toEqual([{ kind: "get", outcome: "ok", exportId: expect.any(String), cells: 1, keyId: kGet.id }]);
    // The key is gone from this schedule (the users rows were replaced): its reads are still listed.
    await q(`DELETE FROM public.connector_keys WHERE id = $1`, [kGet.id]);
    const l = await keyList();
    expect(l.keys.map((k) => k.id)).not.toContain(kGet.id);
    expect(l.audit).toEqual([expect.objectContaining({ keyId: kGet.id, kind: "get", outcome: "ok", cells: 1 })]);
    as("L1");
    kGet = await makeKey({ get: true });
  }, 60_000);

  it("scripts/connector-rollback.sql empties all four connector tables in every schedule (twice is safe)", async () => {
    await send(kGet.token, BOOK);
    await prepared(BOOK);
    expect((await writes(kGet.token)).status).toBe(200);
    const kS = await makeKey({ sched: SB });
    await send(kS.token, BOOK, SB);
    await q(`INSERT INTO s_c3.connector_audit (id, "keyId", "keyName", "userId", "loginId", "userName", kind, outcome) VALUES ('x', 'k', 'K', 'v1', 'L1', 'P', 'get', 'ok')`);
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    const sql = readFileSync(path.resolve(__dirname, "../../../scripts/connector-rollback.sql"), "utf8");
    await q(sql);
    await q(sql);
    for (const s of ["public", "s_c3"]) {
      for (const t of ["connector_audit", "connector_writes", "connector_files", "connector_keys"]) {
        expect(await count(`SELECT count(*) AS n FROM ${s}.${t}`), `${s}.${t}`).toBe(0);
      }
    }
  });
});
