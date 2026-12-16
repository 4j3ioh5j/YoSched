import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #1020 (Pairings Save/Cancel, mockup M1c rev 2) on a REAL Postgres (a private embedded server;
// never the live database). The Pairings dialog's Save sends every change at once to
// POST /api/settings/file-merge/pairings, and the server takes all of them or none: a pairing someone
// else changed meanwhile (409, naming every such row) or one the rules refuse (400, naming it) saves
// nothing. Locks: the code lock, then the name lock (no writer takes them the other way round).

const st = vi.hoisted(() => ({ perms: ["settings:view", "settings:edit"] as string[] }));
vi.mock("@/lib/auth-guard", () => ({
  getSession: async (p?: string) =>
    p === undefined || st.perms.includes(p)
      ? { error: null, session: { user: { id: "u", name: "The owner" } }, userId: "u", permissions: st.perms, staffId: null, loginId: "l1", actor: { loginId: "l1", sv: 0, ep: "e" } }
      : { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) },
}));

let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const req = (body: unknown) => ({ json: async () => body }) as unknown as NextRequest;

async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SID).shared(() => runInScheduleId(SID, fn));
}
async function batch(body: unknown) {
  const { POST } = await import("@/app/api/settings/file-merge/pairings/route");
  const res = await inSchedule(() => POST(req(body)));
  return { status: res.status, body: await res.json() };
}
async function pairing(body: unknown) {
  const { PUT } = await import("@/app/api/settings/file-merge/pairing/route");
  return inSchedule(() => PUT(req(body)));
}
async function codeList(body: unknown) {
  const { PUT } = await import("@/app/api/settings/file-merge/code-aliases/route");
  return inSchedule(() => PUT(req(body)));
}
type Change = { kind: "code" | "name"; text: string; to: string | null; expect: string | null };
const changes = (...c: Change[]) => ({ changes: c });

/** Every remembered text: "code PREOP d", "name JDOE s1", "skip name ZED". */
const state = async () => [
  ...(await q(`SELECT normalized, "shiftTypeId" FROM public.merge_code_aliases`)).rows.map((r) => `code ${r.normalized} ${r.shiftTypeId}`),
  ...(await q(`SELECT normalized, "staffId" FROM public.merge_staff_aliases`)).rows.map((r) => `name ${r.normalized} ${r.staffId}`),
  ...(await q(`SELECT kind, normalized FROM public.merge_skip_texts`)).rows.map((r) => `skip ${r.kind} ${r.normalized}`),
].sort();
let rowN = 0;
const rememberColumn = (fileId: string, normalized: string, target: unknown) =>
  q(`INSERT INTO public.merge_file_columns (id, "fileId", role, header, normalized, target, "updatedAt") VALUES ($1, $2, 'column', $3, $3, $4, now())`, [`c${++rowN}`, fileId, normalized, JSON.stringify(target)]);
const columns = async () => (await q(`SELECT "fileId", normalized FROM public.merge_file_columns ORDER BY "fileId", normalized`)).rows.map((r) => `${r.fileId} ${r.normalized}`);

async function holdLock(key: string) {
  const c = pg.newClient();
  await c.connect();
  await c.query(`SET search_path = public`);
  await c.query("BEGIN");
  await c.query(`SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':' || $1::text || ':' || ''::text, 0))`, [key]);
  return c;
}
const settle = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => "done"), new Promise((r) => setTimeout(() => r("waiting"), ms))]);
const lockWaiters = async () => Number((await q(`SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`)).rows[0].n);
const untilWaiters = (n: number) => vi.waitFor(async () => { if (await lockWaiters() < n) throw new Error("not queued yet"); }, { timeout: 30_000, interval: 50 });

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  SID = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  await q(`SET search_path = public`);
  await q(`INSERT INTO employment_types (id, name, "updatedAt") VALUES ('et', 'Full time', now())`);
  await q(`INSERT INTO staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES ('s1', 'Ann Baker', 'AB', 'et', now()), ('s2', 'Cy Dunn', 'CD', 'et', now())`);
  await q(`INSERT INTO shift_types (id, name, code, "defaultHours", "updatedAt") VALUES ('d', 'Day', 'D', 8, now()), ('e', 'Evening', 'E', 8, now())`);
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
  await q(`DELETE FROM public.merge_staff_aliases`);
  await q(`DELETE FROM public.merge_code_aliases`);
  await q(`DELETE FROM public.merge_skip_texts`);
  await q(`DELETE FROM public.merge_files`);
  await q(`INSERT INTO public.merge_files (id, name, "updatedAt") VALUES ('mf', 'Shared', now())`);
});

describe("card #1020: Save sends every Pairings change at once", () => {
  it("saves codes, names, Don't import and removals together, stamped with who saved them", async () => {
    expect((await pairing({ kind: "name", text: "OLD", to: "s1", expect: null })).status).toBe(200);
    const r = await batch(changes(
      { kind: "code", text: "PREOP", to: "d", expect: null },
      { kind: "name", text: "Jdoe", to: "s2", expect: null },
      { kind: "name", text: "ZED", to: "!skip", expect: null },
      { kind: "name", text: "old", to: null, expect: "s1" },
    ));
    expect(r.status).toBe(200);
    expect(r.body.saved).toEqual(expect.arrayContaining([{ kind: "code", normalized: "PREOP" }, { kind: "name", normalized: "OLD" }]));
    expect(r.body.saved).toHaveLength(4);
    expect(await state()).toEqual(["code PREOP d", "name JDOE s2", "skip name ZED"]);
    expect((await q(`SELECT "createdBy" FROM public.merge_staff_aliases`)).rows[0].createdBy).toBe("The owner");
  }, 60_000);

  it("all or nothing: a row someone else changed meanwhile saves NOTHING, and the 409 names every such row", async () => {
    expect((await pairing({ kind: "name", text: "JDOE", to: "s1", expect: null })).status).toBe(200);
    expect((await pairing({ kind: "code", text: "PREOP", to: "d", expect: null })).status).toBe(200);
    const r = await batch(changes(
      { kind: "name", text: "ZED", to: "s1", expect: null },
      { kind: "name", text: "JDOE", to: "s2", expect: null }, // the page thought JDOE was no one's
      { kind: "code", text: "PREOP", to: "e", expect: "e" }, // and PREOP was E's
    ));
    expect(r.status).toBe(409);
    expect(r.body.stale).toEqual(expect.arrayContaining([{ kind: "name", normalized: "JDOE" }, { kind: "code", normalized: "PREOP" }]));
    expect(r.body.stale).toHaveLength(2);
    expect(await state()).toEqual(["code PREOP d", "name JDOE s1"]); // ZED was not saved
  }, 60_000);

  it("all or nothing: a change the rules refuse saves nothing, and the 400 names that row", async () => {
    const r = await batch(changes(
      { kind: "code", text: "PREOP", to: "d", expect: null },
      { kind: "name", text: "AB", to: "s2", expect: null }, // AB is Ann's initials
    ));
    expect(r.status).toBe(400);
    expect(r.body.refused).toEqual({ kind: "name", normalized: "AB" });
    expect(r.body.error).toMatch(/^"AB": /);
    expect(await state()).toEqual([]);
  }, 60_000);

  it("a refused change after a written one rolls the written one back, file answers included", async () => {
    expect((await pairing({ kind: "name", text: "JDOE", to: "s1", expect: null })).status).toBe(200);
    await rememberColumn("mf", "JDOE", { kind: "staff", staffId: "s1" });
    const r = await batch(changes(
      { kind: "name", text: "JDOE", to: "s2", expect: "s1" },
      { kind: "name", text: "CD", to: "!skip", expect: null }, // CD is Cy's initials: refused
    ));
    expect(r.status).toBe(400);
    expect(await state()).toEqual(["name JDOE s1"]);
    expect(await columns()).toEqual(["mf JDOE"]);
  }, 60_000);

  it("a name moved in a batch forgets every file's remembered person answer for it (card #1022 W2)", async () => {
    expect((await pairing({ kind: "name", text: "JDOE", to: "s1", expect: null })).status).toBe(200);
    await rememberColumn("mf", "JDOE", { kind: "staff", staffId: "s1" });
    await rememberColumn("mf", "KEEP", { kind: "staff", staffId: "s1" });
    expect((await batch(changes({ kind: "name", text: "JDOE", to: "s2", expect: "s1" }))).status).toBe(200);
    expect(await columns()).toEqual(["mf KEEP"]);
  }, 60_000);

  it("removals go first, so a person at the other-names limit can swap one name for another in one Save", async () => {
    for (let i = 1; i <= 10; i++) expect((await pairing({ kind: "name", text: `N${i}`, to: "s1", expect: null })).status).toBe(200);
    const r = await batch(changes(
      { kind: "name", text: "NEW", to: "s1", expect: null },
      { kind: "name", text: "N3", to: null, expect: "s1" },
    ));
    expect(r.status).toBe(200);
    expect((await state()).filter((s) => s.endsWith(" s1"))).toHaveLength(10);
    expect(await state()).toContain("name NEW s1");
    expect(await state()).not.toContain("name N3 s1");
  }, 60_000);

  it("refuses a malformed request before touching the database", async () => {
    const held = await holdLock("merge-aliases");
    try {
      const many = Array.from({ length: 201 }, (_, i) => ({ kind: "name", text: `T${i}`, to: "s1", expect: null }));
      for (const [body, re] of [
        [{ changes: many }, /at most 200/i],
        [{ changes: [] }, /nothing to save/i],
        [{}, /list of changes/i],
        [{ changes: "x" }, /list of changes/i],
        [changes({ kind: "name", text: "jdoe", to: "s1", expect: null }, { kind: "name", text: " JDOE ", to: "s2", expect: null }), /changed twice/i],
        [changes({ kind: "name", text: "", to: "s1", expect: null }), /name to remember/i],
        [changes({ kind: "shift" as "code", text: "A", to: "d", expect: null }), /code or a name/i],
        [changes({ kind: "code", text: "A", to: "", expect: null }), /shift type/i],
        [{ changes: [{ kind: "code", text: "A", to: "d" }] }, /reload/i],
        [changes({ kind: "code", text: "X".repeat(61), to: "d", expect: null }), /at most 60/i],
      ] as const) {
        const p = batch(body);
        expect(await settle(p, 2_000)).toBe("done"); // never waited for the held name lock
        const r = await p;
        expect(r.status).toBe(400);
        expect(r.body.error).toMatch(re);
      }
    } finally {
      await held.query("COMMIT");
      await held.end();
    }
    expect(await state()).toEqual([]);
  }, 60_000);

  it("only people who can edit Settings may save", async () => {
    st.perms = ["settings:view"];
    expect((await batch(changes({ kind: "code", text: "PREOP", to: "d", expect: null }))).status).toBe(403);
    expect(await state()).toEqual([]);
  }, 60_000);
});

describe("card #1020: lock order code → name", () => {
  it("a batch takes the code lock before it waits for the name lock, and holds both to its end", async () => {
    const held = await holdLock("merge-aliases"); // as a Show remembering a person answer does
    let p: Promise<{ status: number }> | null = null;
    let codeSave: Promise<Response> | null = null;
    try {
      p = batch(changes({ kind: "name", text: "JDOE", to: "s1", expect: null }, { kind: "code", text: "PREOP", to: "d", expect: null }));
      await untilWaiters(1);
      expect(await settle(p, 300)).toBe("waiting");
      // The batch holds the code lock now: a Settings code list save queues behind it.
      codeSave = codeList({ shiftTypeId: "e", aliases: ["LATE"], aliasesAtLoad: [] });
      await untilWaiters(2);
      expect(await settle(codeSave, 300)).toBe("waiting");
      await held.query("COMMIT");
    } finally {
      await held.end();
    }
    expect((await p!).status).toBe(200);
    expect((await codeSave!).status).toBe(200);
    expect(await state()).toEqual(["code LATE e", "code PREOP d", "name JDOE s1"]);
  }, 60_000);

  it("a batch of names only never takes the code lock", async () => {
    const held = await holdLock("merge-code-aliases");
    try {
      const p = batch(changes({ kind: "name", text: "JDOE", to: "s1", expect: null }));
      expect(await settle(p, 5_000)).toBe("done");
      expect((await p).status).toBe(200);
    } finally {
      await held.query("COMMIT");
      await held.end();
    }
  }, 60_000);
});
