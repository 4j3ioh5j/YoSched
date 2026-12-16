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
