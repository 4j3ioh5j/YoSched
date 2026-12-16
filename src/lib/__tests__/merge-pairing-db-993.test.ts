import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #993 P3b: the one-pairing route on a REAL Postgres (a private embedded server; never the live
// database). A move is one transaction under the same advisory lock as the Settings list of that kind,
// and it reads who owns the text INSIDE that lock: a list save that lands while it waits makes it 409.

const st = vi.hoisted(() => ({ perms: ["settings:view", "settings:edit"] as string[] }));
vi.mock("@/lib/auth-guard", () => ({
  getSession: async (p?: string) =>
    p === undefined || st.perms.includes(p)
      ? { error: null, session: { user: { id: "u" } }, userId: "u", permissions: st.perms, staffId: null }
      : { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) },
}));

let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const req = (body: unknown) => ({ json: async () => body }) as unknown as NextRequest;

async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  return runInScheduleId(SID, fn);
}
async function pairing(body: unknown) {
  const { PUT } = await import("@/app/api/settings/file-merge/pairing/route");
  return inSchedule(() => PUT(req(body)));
}
async function codeList(body: unknown) {
  const { PUT } = await import("@/app/api/settings/file-merge/code-aliases/route");
  return inSchedule(() => PUT(req(body)));
}
async function nameList(body: unknown) {
  const { PUT } = await import("@/app/api/settings/file-merge/aliases/route");
  return inSchedule(() => PUT(req(body)));
}
const skips = async () => (await q(`SELECT kind, alias, normalized FROM public.merge_skip_texts ORDER BY kind, normalized`)).rows.map((r) => [r.kind, r.alias, r.normalized]);
const codes = async () => (await q(`SELECT "shiftTypeId", alias, normalized FROM public.merge_code_aliases ORDER BY "shiftTypeId", normalized`)).rows.map((r) => [r.shiftTypeId, r.alias, r.normalized]);
const names = async () => (await q(`SELECT "staffId", alias, normalized FROM public.merge_staff_aliases ORDER BY "staffId", normalized`)).rows.map((r) => [r.staffId, r.alias, r.normalized]);
/** Hold one of the merge locks on another connection, exactly as advisoryXactLock takes it. */
async function holdLock(namespace: string) {
  const c = pg.newClient();
  await c.connect();
  await c.query(`SET search_path = public`);
  await c.query("BEGIN");
  await c.query(`SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':' || $1::text || ':' || ''::text, 0))`, [namespace]);
  return c;
}
const settle = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => "done"), new Promise((r) => setTimeout(() => r("waiting"), ms))]);

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  SID = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  await q(`SET search_path = public`);
  await q(`INSERT INTO employment_types (id, name, "updatedAt") VALUES ('et', 'Full time', now())`);
  await q(`INSERT INTO staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES
    ('s1', 'Ann Baker', 'AB', 'et', now()), ('s2', 'Cy Dunn', 'CD', 'et', now())`);
  await q(`INSERT INTO shift_types (id, name, code, "defaultHours", "updatedAt") VALUES
    ('d', 'Day', 'D', 8, now()), ('e', 'Evening', 'E', 8, now())`);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 60_000);
beforeEach(async () => {
  st.perms = ["settings:view", "settings:edit"];
  await q(`DELETE FROM public.merge_code_aliases`);
  await q(`DELETE FROM public.merge_staff_aliases`);
  await q(`DELETE FROM public.merge_skip_texts`);
});

describe("card #993 P3b: PUT /api/settings/file-merge/pairing on a real database", () => {
  it("remembers, moves (one row, under the unique text) and forgets a code", async () => {
    expect((await pairing({ kind: "code", text: "Preop", to: "d", expect: null })).status).toBe(200);
    expect(await codes()).toEqual([["d", "Preop", "PREOP"]]);
    expect((await pairing({ kind: "code", text: "PREOP", to: "e", expect: "d" })).status).toBe(200);
    expect(await codes()).toEqual([["e", "PREOP", "PREOP"]]);
    expect((await pairing({ kind: "code", text: "preop", to: null, expect: "e" })).status).toBe(200);
    expect(await codes()).toEqual([]);
  }, 60_000);

  it("moves a name from one person to another; a refused move writes nothing", async () => {
    expect((await pairing({ kind: "name", text: "Dr Baker", to: "s1", expect: null })).status).toBe(200);
    expect((await pairing({ kind: "name", text: "Dr Baker", to: "s2", expect: "s1" })).status).toBe(200);
    expect(await names()).toEqual([["s2", "Dr Baker", "DR BAKER"]]);
    expect((await pairing({ kind: "name", text: "AB", to: "s2", expect: null })).status).toBe(400);
    expect((await pairing({ kind: "name", text: "Dr Baker", to: "s1", expect: "s1" })).status).toBe(409);
    expect(await names()).toEqual([["s2", "Dr Baker", "DR BAKER"]]);
  }, 60_000);

  it("waits for the code lock, then reads the owner inside it: a list save that landed meanwhile makes it 409", async () => {
    const held = await holdLock("merge-code-aliases");
    const p = pairing({ kind: "code", text: "Preop", to: "d", expect: null });
    try {
      expect(await settle(p, 800)).toBe("waiting");
      await held.query(`INSERT INTO merge_code_aliases (id, "shiftTypeId", alias, normalized) VALUES ('x1', 'e', 'PREOP', 'PREOP')`);
      await held.query("COMMIT");
    } finally {
      await held.end();
    }
    expect((await p).status).toBe(409);
    expect(await codes()).toEqual([["e", "PREOP", "PREOP"]]);
  }, 60_000);

  it("waits for the name lock too", async () => {
    const held = await holdLock("merge-aliases");
    const p = pairing({ kind: "name", text: "Doc", to: "s1", expect: null });
    try {
      expect(await settle(p, 800)).toBe("waiting");
      await held.query("COMMIT");
    } finally {
      await held.end();
    }
    expect((await p).status).toBe(200);
    expect(await names()).toEqual([["s1", "Doc", "DOC"]]);
  }, 60_000);

  it("a pairing and a Settings list save at once: both end consistent, one text means one shift", async () => {
    const [a, b] = await Promise.all([
      pairing({ kind: "code", text: "Preop", to: "d", expect: null }),
      codeList({ shiftTypeId: "e", aliases: ["PREOP"], aliasesAtLoad: [] }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    expect(await codes()).toHaveLength(1);
  }, 60_000);

  it("two dialogs remembering the same text at once: one wins, the other is told (409)", async () => {
    const [a, b] = await Promise.all([
      pairing({ kind: "code", text: "Preop", to: "d", expect: null }),
      pairing({ kind: "code", text: "Preop", to: "e", expect: null }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await codes()).toHaveLength(1);
  }, 60_000);

  it("needs settings:edit", async () => {
    st.perms = ["settings:view"];
    expect((await pairing({ kind: "code", text: "Preop", to: "d", expect: null })).status).toBe(403);
    expect(await codes()).toEqual([]);
  }, 60_000);
});

describe("card #993 P3c: Don't import remembered, and who/when, on a real database", () => {
  it("a code goes to Don't import and back; the skip owns the text meanwhile", async () => {
    expect((await pairing({ kind: "code", text: "Preop", to: "d", expect: null })).status).toBe(200);
    expect((await pairing({ kind: "code", text: "PREOP", to: "!skip", expect: "d" })).status).toBe(200);
    expect(await codes()).toEqual([]);
    expect(await skips()).toEqual([["code", "PREOP", "PREOP"]]);
    // A cached P3b page names no one for it: refused, never overwritten.
    expect((await pairing({ kind: "code", text: "preop", to: "e", expect: null })).status).toBe(409);
    expect(await skips()).toEqual([["code", "PREOP", "PREOP"]]);
    expect((await pairing({ kind: "code", text: "preop", to: "e", expect: "!skip" })).status).toBe(200);
    expect(await skips()).toEqual([]);
    expect(await codes()).toEqual([["e", "preop", "PREOP"]]);
    expect((await pairing({ kind: "code", text: "x", to: "!skip", expect: null })).status).toBe(200);
    expect((await pairing({ kind: "code", text: "X", to: null, expect: "!skip" })).status).toBe(200);
    expect(await skips()).toEqual([]);
  }, 60_000);

  it("refuses Don't import for a real code, a person's initials or name, and over the limit", async () => {
    expect((await pairing({ kind: "code", text: "d", to: "!skip", expect: null })).status).toBe(400);
    expect((await pairing({ kind: "name", text: "ab", to: "!skip", expect: null })).status).toBe(400);
    expect((await pairing({ kind: "name", text: "Cy  Dunn", to: "!skip", expect: null })).status).toBe(400);
    expect(await skips()).toEqual([]);
    const { SKIP_TEXTS_MAX } = await import("@/lib/merge-pairing");
    await q(`INSERT INTO merge_skip_texts (id, kind, alias, normalized) SELECT 'k' || g, 'name', 'N' || g, 'N' || g FROM generate_series(1, ${SKIP_TEXTS_MAX}) g`);
    expect((await pairing({ kind: "name", text: "One more", to: "!skip", expect: null })).status).toBe(400);
    expect((await pairing({ kind: "code", text: "One more", to: "!skip", expect: null })).status).toBe(200); // per kind
  }, 60_000);

  it("a name remembered as Don't import moves to a person and back", async () => {
    expect((await pairing({ kind: "name", text: "Locum", to: "!skip", expect: null })).status).toBe(200);
    expect((await pairing({ kind: "name", text: "Locum", to: "s1", expect: null })).status).toBe(409);
    expect((await pairing({ kind: "name", text: "Locum", to: "s1", expect: "!skip" })).status).toBe(200);
    expect(await names()).toEqual([["s1", "Locum", "LOCUM"]]);
    expect(await skips()).toEqual([]);
    expect((await pairing({ kind: "name", text: "Locum", to: "!skip", expect: "s1" })).status).toBe(200);
    expect(await names()).toEqual([]);
    expect(await skips()).toEqual([["name", "Locum", "LOCUM"]]);
  }, 60_000);

  it("stamps who and when on a new or moved pairing; a no-op keeps them", async () => {
    expect((await pairing({ kind: "code", text: "Preop", to: "d", expect: null })).status).toBe(200);
    const one = (await q(`SELECT "createdAt", "createdBy", "createdById" FROM merge_code_aliases`)).rows[0];
    expect(one.createdAt).toBeInstanceOf(Date);
    expect(one.createdBy).toBe("A user");
    expect(one.createdById).toBe("u");
    await q(`UPDATE merge_code_aliases SET "createdAt" = '2020-01-01'`);
    expect((await pairing({ kind: "code", text: "Preop", to: "d", expect: "d" })).status).toBe(200);
    expect((await q(`SELECT "createdAt" FROM merge_code_aliases`)).rows[0].createdAt.toISOString()).toBe("2020-01-01T00:00:00.000Z");
    expect((await pairing({ kind: "code", text: "Preop", to: "!skip", expect: "d" })).status).toBe(200);
    expect((await q(`SELECT "createdBy", "createdById" FROM merge_skip_texts`)).rows[0]).toEqual({ createdBy: "A user", createdById: "u" });
  }, 60_000);

  it("a Settings list save keeps the stamps of unchanged texts, stamps new ones, and frees the skips it assigns", async () => {
    await q(`INSERT INTO merge_code_aliases (id, "shiftTypeId", alias, normalized, "createdAt", "createdBy") VALUES ('a1', 'd', 'Preop', 'PREOP', '2020-01-01', 'Old')`);
    await q(`INSERT INTO merge_code_aliases (id, "shiftTypeId", alias, normalized) VALUES ('a2', 'd', 'Was', 'WAS')`);
    await q(`INSERT INTO merge_skip_texts (id, kind, alias, normalized) VALUES ('k1', 'code', 'NEW', 'NEW'), ('k2', 'code', 'Other', 'OTHER'), ('k3', 'name', 'New', 'NEW')`);
    expect((await codeList({ shiftTypeId: "d", aliases: ["Preop", "New"], aliasesAtLoad: ["Preop", "Was"] })).status).toBe(200);
    const rows = (await q(`SELECT alias, "createdAt", "createdBy" FROM merge_code_aliases ORDER BY alias`)).rows;
    expect(rows.map((r) => [r.alias, r.createdBy])).toEqual([["New", "A user"], ["Preop", "Old"]]);
    expect(rows[1].createdAt.toISOString()).toBe("2020-01-01T00:00:00.000Z");
    // Only the code skip of the text it assigns goes; another code's and the name's stay.
    expect(await skips()).toEqual([["code", "Other", "OTHER"], ["name", "New", "NEW"]]);
    expect((await nameList({ staffId: "s1", aliases: ["New"], aliasesAtLoad: [] })).status).toBe(200);
    expect(await skips()).toEqual([["code", "Other", "OTHER"]]);
    expect((await q(`SELECT "createdBy" FROM merge_staff_aliases`)).rows[0].createdBy).toBe("A user");
  }, 60_000);

  it("Don't import and a Settings list save of the same text at once: never both forms", async () => {
    for (let i = 0; i < 3; i++) {
      await q(`DELETE FROM merge_code_aliases`);
      await q(`DELETE FROM merge_skip_texts`);
      const [a, b] = await Promise.all([
        pairing({ kind: "code", text: "Preop", to: "!skip", expect: null }),
        codeList({ shiftTypeId: "e", aliases: ["PREOP"], aliasesAtLoad: [] }),
      ]);
      expect([200, 409]).toContain(a.status);
      expect(b.status).toBe(200);
      expect((await codes()).length + (await skips()).length).toBe(1);
    }
  }, 60_000);

  it("waits for the code lock and reads a skip saved meanwhile (409 for a page that loaded none)", async () => {
    const held = await holdLock("merge-code-aliases");
    const p = pairing({ kind: "code", text: "Preop", to: "d", expect: null });
    try {
      expect(await settle(p, 800)).toBe("waiting");
      await held.query(`INSERT INTO merge_skip_texts (id, kind, alias, normalized) VALUES ('k9', 'code', 'PREOP', 'PREOP')`);
      await held.query("COMMIT");
    } finally {
      await held.end();
    }
    expect((await p).status).toBe(409);
    expect(await codes()).toEqual([]);
  }, 60_000);
});

describe("card #993 P3c-2: GET /api/settings/file-merge/pairing (the Pairings list) on a real database", () => {
  async function list() {
    const { GET } = await import("@/app/api/settings/file-merge/pairing/route");
    return inSchedule(() => GET());
  }
  const stamp = (d: string | null, by: string | null) => ({ createdAt: d ? new Date(d) : null, createdBy: by });
  it("Settings viewers and people who may merge may read it; anyone else 403; mayEdit is settings:edit", async () => {
    st.perms = ["settings:view"];
    let r = await list();
    expect(r.status).toBe(200);
    expect((await r.json()).mayEdit).toBe(false);
    st.perms = ["schedule:edit"]; // may merge (no extra permission set)
    r = await list();
    expect(r.status).toBe(200);
    expect((await r.json()).mayEdit).toBe(false);
    st.perms = ["requests:view"];
    expect((await list()).status).toBe(403);
    st.perms = ["settings:view", "settings:edit"];
    expect((await list()).status === 200 && (await (await list()).json()).mayEdit).toBe(true);
  }, 60_000);
  it("lists codes and names (Don't import as \"!skip\") newest first, unrecorded last, then by text; live owners only; nothing is written", async () => {
    await q(`INSERT INTO merge_code_aliases (id, "shiftTypeId", alias, normalized, "createdAt", "createdBy") VALUES
      ('c1', 'd', 'Days', 'DAYS', '2026-12-01T10:00:00Z', 'Ann'), ('c2', 'e', 'Eve', 'EVE', NULL, NULL),
      ('c3', 'gone', 'Old', 'OLD', '2026-12-10T10:00:00Z', 'Ann'), ('c4', 'd', 'Bday', 'BDAY', NULL, NULL)`);
    await q(`INSERT INTO merge_skip_texts (id, kind, alias, normalized, "createdAt", "createdBy") VALUES
      ('k1', 'code', 'ZQ', 'ZQ', '2026-12-05T10:00:00Z', 'Cy'), ('k2', 'code', 'Days', 'DAYS', '2026-12-09T10:00:00Z', 'Cy'),
      ('k3', 'name', 'Visitor', 'VISITOR', '2026-12-02T10:00:00Z', 'Cy')`);
    await q(`INSERT INTO merge_staff_aliases (id, "staffId", alias, normalized, "createdAt", "createdBy") VALUES
      ('n1', 's1', 'Dr Baker', 'DR BAKER', '2026-12-03T10:00:00Z', 'Ann'), ('n2', 'gone', 'Ghost', 'GHOST', NULL, NULL),
      ('n3', 's1', 'Twin', 'TWIN', NULL, NULL), ('n4', 's2', 'Twin', 'TWIN', NULL, NULL)`);
    const before = await codes();
    const r = await list();
    expect(r.status).toBe(200);
    const b = await r.json();
    const row = (x: { text: string; to: string | null; createdAt: string | null; createdBy: string | null; conflict?: boolean }) =>
      [x.text, x.to, x.createdAt, x.createdBy, x.conflict ?? false];
    // A deleted shift type's code is left out (and NOT deleted: a GET writes nothing); the alias wins over a
    // skip of the same text (readers take it); the skip ZQ is listed as "!skip".
    expect(b.codes.map(row)).toEqual([
      ["ZQ", "!skip", "2026-12-05T10:00:00.000Z", "Cy", false],
      ["Days", "d", "2026-12-01T10:00:00.000Z", "Ann", false],
      ["Bday", "d", null, null, false],
      ["Eve", "e", null, null, false],
    ]);
    expect(await codes()).toEqual(before);
    // A removed person's name is left out; a text two people hold is listed once, marked, with no owner.
    expect(b.names.map(row)).toEqual([
      ["Dr Baker", "s1", "2026-12-03T10:00:00.000Z", "Ann", false],
      ["Visitor", "!skip", "2026-12-02T10:00:00.000Z", "Cy", false],
      ["Twin", null, null, null, true],
    ]);
    expect(b.codes[0].normalized).toBe("ZQ");
  }, 60_000);
});
