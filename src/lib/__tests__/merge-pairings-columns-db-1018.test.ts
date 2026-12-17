import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #1018 L3b on a REAL Postgres (a private embedded server; never the live database). The Pairings
// dialog lists every file's remembered columns (GET /pairing `files`) and removes them with its Save
// (POST /pairings-columns), together with its Shifts and Staff changes: all or none. Locks: the file
// rows, then the code lock, then the name lock, all before a column row is read or deleted (review
// #7416 W1), so a name writer deleting person answers under the name lock never deadlocks with it.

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
async function save(body: unknown) {
  const { POST } = await import("@/app/api/settings/file-merge/pairings-columns/route");
  const res = await inSchedule(() => POST(req(body)));
  return { status: res.status, body: await res.json() };
}
async function list() {
  const { GET } = await import("@/app/api/settings/file-merge/pairing/route");
  const res = await inSchedule(() => GET());
  return { status: res.status, body: await res.json() };
}
async function pairing(body: unknown) {
  const { PUT } = await import("@/app/api/settings/file-merge/pairing/route");
  return inSchedule(() => PUT(req(body)));
}
async function nameList(body: unknown) {
  const { PUT } = await import("@/app/api/settings/file-merge/aliases/route");
  return inSchedule(() => PUT(req(body)));
}

const remember = (id: string, fileId: string, header: string, target: unknown, role = "column") =>
  q(`INSERT INTO public.merge_file_columns (id, "fileId", role, header, normalized, target, "updatedAt") VALUES ($1, $2, $3, $4, upper($4), $5, now())`, [id, fileId, role, header, JSON.stringify(target)]);
const ids = async () => (await q(`SELECT id FROM public.merge_file_columns ORDER BY id`)).rows.map((r) => r.id);
const stamp = async (id: string) => ((await q(`SELECT "updatedAt" FROM public.merge_file_columns WHERE id = $1`, [id])).rows[0].updatedAt as Date).toISOString();
const col = async (id: string) => ({ id, updatedAt: await stamp(id) });
const names = async () => (await q(`SELECT normalized, "staffId" FROM public.merge_staff_aliases ORDER BY normalized`)).rows.map((r) => `${r.normalized} ${r.staffId}`);

async function holdOn(sql: string, p: unknown[]) {
  const c = pg.newClient();
  await c.connect();
  await c.query(`SET search_path = public`);
  await c.query("BEGIN");
  await c.query(sql, p);
  return c;
}
const LOCK = `SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':' || $1::text || ':' || ''::text, 0))`;
const settle = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => "done"), new Promise((r) => setTimeout(() => r("waiting"), ms))]);
const waiters = async (locktype: string) => Number((await q(`SELECT count(*) AS n FROM pg_locks WHERE locktype = $1 AND NOT granted`, [locktype])).rows[0].n);
const untilWaiting = (locktype: string) => vi.waitFor(async () => { if (await waiters(locktype) === 0) throw new Error("no one waits yet"); }, { timeout: 30_000, interval: 50 });

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  SID = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  await q(`SET search_path = public`);
  await q(`INSERT INTO employment_types (id, name, "updatedAt") VALUES ('et', 'Full time', now())`);
  await q(`INSERT INTO staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES ('s1', 'Ann Baker', 'AB', 'et', now()), ('s2', 'Cy Dunn', 'CD', 'et', now())`);
  await q(`INSERT INTO shift_types (id, name, code, "defaultHours", "updatedAt") VALUES ('d', 'Day', 'D', 8, now()), ('e', 'Evening', 'E', 8, now())`);
  await q(`INSERT INTO shift_types (id, name, code, "defaultHours", "dedicatedColumn", "updatedAt") VALUES ('icu', 'ICU', 'ICU', 8, true, now())`);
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
  await q(`INSERT INTO public.merge_files (id, name, "updatedAt") VALUES ('mf', 'Shared', now()), ('mf2', 'Another', now()), ('mf3', 'Empty', now())`);
  await remember("a1", "mf", "ICU COL", { kind: "ded", shiftTypeId: "icu" });
  await remember("a2", "mf", "JDOE", { kind: "staff", staffId: "s1" });
  await remember("a3", "mf", "NOTE", { kind: "ignore" });
  await remember("a4", "mf", "DATE", { nth: 1 }, "date");
  await remember("b1", "mf2", "JDOE", { kind: "staff", staffId: "s2" });
  await remember("b2", "mf2", "GONE", { kind: "ded", shiftTypeId: "nope" });
});

describe("card #1018 L3b: the Pairings list shows every file's remembered columns", () => {
  it("files by name, the date row first, then columns by header; each read as what its answer means", async () => {
    const r = await list();
    expect(r.status).toBe(200);
    expect(r.body.files.map((f: { name: string }) => f.name)).toEqual(["Another", "Shared"]); // Empty remembers nothing
    const shared = r.body.files.find((f: { id: string }) => f.id === "mf");
    expect(shared.columns.map((c: { header: string; answer: string }) => `${c.header} → ${c.answer}`)).toEqual([
      `DATE → Dates (the 2nd "DATE" column)`, "ICU COL → ICU", "JDOE → AB", "NOTE → Don't import",
    ]);
    expect(shared.columns[0]).toMatchObject({ role: "date", nth: 1, gone: false });
    const other = r.body.files.find((f: { id: string }) => f.id === "mf2");
    expect(other.columns.map((c: { header: string; answer: string; gone: boolean }) => `${c.header} → ${c.answer} ${c.gone}`)).toEqual([
      "GONE → (deleted: asked again) true", "JDOE → CD false",
    ]);
    expect(shared.columns[1].updatedAt).toBe(await stamp("a1"));
  }, 60_000);
});

describe("card #1018 L3b: Save removes the named columns, with the pairing changes, all or none", () => {
  it("deletes only the named rows; others in the same and other files stay", async () => {
    const r = await save({ columns: [await col("a1"), await col("b2")] });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ saved: [], removedColumns: ["a1", "b2"] });
    expect(await ids()).toEqual(["a2", "a3", "a4", "b1"]);
  }, 60_000);

  it("a mixed Save: column removals and a name pairing both land", async () => {
    const r = await save({ columns: [await col("a3")], changes: [{ kind: "name", text: "ZED", to: "s2", expect: null }] });
    expect(r.status).toBe(200);
    expect(r.body.saved).toEqual([{ kind: "name", normalized: "ZED" }]);
    expect(await ids()).toEqual(["a1", "a2", "a4", "b1", "b2"]);
    expect(await names()).toEqual(["ZED s2"]);
  }, 60_000);

  it("removing a person answer and moving that name in one Save is not a stale miss", async () => {
    expect((await pairing({ kind: "name", text: "JDOE", to: "s1", expect: null })).status).toBe(200); // forgets a2, b1
    await remember("a5", "mf", "JDOE", { kind: "staff", staffId: "s1" });
    const r = await save({ columns: [await col("a5")], changes: [{ kind: "name", text: "JDOE", to: "s2", expect: "s1" }] });
    expect(r.status).toBe(200);
    expect(await names()).toEqual(["JDOE s2"]);
    expect(await ids()).toEqual(["a1", "a3", "a4", "b2"]);
  }, 60_000);

  it("a row a Show updated after the list loaded it → 409 naming it; nothing deleted, no pairing saved", async () => {
    const loaded = await col("a1");
    await q(`UPDATE public.merge_file_columns SET target = '{"kind":"ignore"}', "updatedAt" = now() + interval '1 second' WHERE id = 'a1'`);
    const r = await save({ columns: [loaded, await col("a3")], changes: [{ kind: "name", text: "ZED", to: "s2", expect: null }] });
    expect(r.status).toBe(409);
    expect(r.body.stale).toEqual([{ kind: "column", id: "a1" }]);
    expect(await ids()).toEqual(["a1", "a2", "a3", "a4", "b1", "b2"]);
    expect(await names()).toEqual([]);
  }, 60_000);

  it("a forgotten file (its rows went with it) → 409 naming every such row; the rest stays", async () => {
    const loaded = [await col("b1"), await col("b2"), await col("a3")];
    await q(`DELETE FROM public.merge_files WHERE id = 'mf2'`);
    const r = await save({ columns: loaded });
    expect(r.status).toBe(409);
    expect(r.body.stale).toEqual([{ kind: "column", id: "b1" }, { kind: "column", id: "b2" }]);
    expect(await ids()).toEqual(["a1", "a2", "a3", "a4"]);
  }, 60_000);

  it("a pairing the rules refuse (400) removes no column", async () => {
    // AB is Ann's initials: it can't be remembered as Don't import.
    const r = await save({ columns: [await col("a1")], changes: [{ kind: "name", text: "AB", to: "!skip", expect: null }] });
    expect(r.status).toBe(400);
    expect(r.body.refused).toEqual({ kind: "name", normalized: "AB" });
    expect(await ids()).toEqual(["a1", "a2", "a3", "a4", "b1", "b2"]);
  }, 60_000);

  it("a stale pairing (409) removes no column", async () => {
    expect((await pairing({ kind: "name", text: "ZED", to: "s1", expect: null })).status).toBe(200);
    const r = await save({ columns: [await col("a1")], changes: [{ kind: "name", text: "ZED", to: "s2", expect: null }] });
    expect(r.status).toBe(409);
    expect(r.body.stale).toEqual([{ kind: "name", normalized: "ZED" }]);
    expect(await ids()).toEqual(["a1", "a2", "a3", "a4", "b1", "b2"]);
  }, 60_000);

  it("refuses a malformed request before touching the database", async () => {
    for (const body of [
      {}, { columns: [] }, { columns: "a1" }, { columns: [{ id: "a1" }] }, { columns: [{ updatedAt: new Date().toISOString() }] },
      { columns: [{ id: "a1", updatedAt: "not a date" }] }, { columns: [await col("a1"), await col("a1")] },
      { columns: [await col("a1")], changes: "x" }, { columns: [await col("a1")], changes: [{ kind: "x" }] },
      { columns: Array.from({ length: 1001 }, (_, i) => ({ id: `z${i}`, updatedAt: new Date().toISOString() })) },
    ]) {
      const r = await save(body);
      expect(r.status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    expect(await ids()).toEqual(["a1", "a2", "a3", "a4", "b1", "b2"]);
  }, 60_000);

  it("only people who can edit Settings may save", async () => {
    st.perms = ["settings:view"];
    expect((await save({ columns: [await col("a1")] })).status).toBe(403);
    expect(await ids()).toEqual(["a1", "a2", "a3", "a4", "b1", "b2"]);
  }, 60_000);
});

describe("card #1018 L3b: lock order file → code → name, before any column row (review #7416 W1)", () => {
  it("a name writer holding the name lock deletes a row the Save names: no deadlock; the Save then sees it gone (409)", async () => {
    // As Settings › other names or a Pairings name change: the name lock, then forgetPersonAnswers.
    const held = await holdOn(LOCK, ["merge-aliases"]);
    let p: Promise<{ status: number; body: { stale?: unknown } }> | null = null;
    try {
      p = save({ columns: [await col("a2"), await col("a3")], changes: [{ kind: "name", text: "ZED", to: "s2", expect: null }] });
      await untilWaiting("advisory");
      expect(await settle(p, 300)).toBe("waiting");
      // The Save holds the file row lock but no column row: this delete does not wait.
      const del = held.query(`DELETE FROM merge_file_columns WHERE role = 'column' AND normalized = 'JDOE' AND target->>'kind' = 'staff'`);
      expect(await settle(del, 5_000)).toBe("done");
      await held.query("COMMIT");
    } finally {
      await held.end();
    }
    const r = await p!;
    expect(r.status).toBe(409);
    expect(r.body.stale).toEqual([{ kind: "column", id: "a2" }]);
    expect(await ids()).toEqual(["a1", "a3", "a4", "b2"]);
    expect(await names()).toEqual([]);
  }, 60_000);

  it("a Settings other-names save and a mixed Save run concurrently: both finish (no deadlock)", async () => {
    const held = await holdOn(`SELECT id FROM merge_files WHERE id = 'mf' FOR UPDATE`, []); // as a Show of the file
    let p: Promise<{ status: number }> | null = null;
    let names2: Promise<Response> | null = null;
    try {
      p = save({ columns: [await col("a2")], changes: [{ kind: "name", text: "ZED", to: "s2", expect: null }] });
      await untilWaiting("transactionid");
      expect(await settle(p, 300)).toBe("waiting");
      // The Save waits on the file and holds no name lock yet: a name list save goes straight through.
      names2 = nameList({ staffId: "s1", aliases: ["JDOE"], aliasesAtLoad: [] });
      expect(await settle(names2, 5_000)).toBe("done");
      await held.query("COMMIT");
    } finally {
      await held.end();
    }
    expect((await names2!).status).toBe(200);
    // The name save forgot every JDOE person answer (a2 included) before the Save got the file lock.
    const r = await p!;
    expect(r.status).toBe(409);
    expect(await ids()).toEqual(["a1", "a3", "a4", "b2"]);
  }, 60_000);

  it("a Save waits for a Show of the same file; one of another file does not hold it up", async () => {
    const held = await holdOn(`SELECT id FROM merge_files WHERE id = 'mf2' FOR UPDATE`, []);
    try {
      const r = await save({ columns: [await col("a3")] });
      expect(r.status).toBe(200);
      const p = save({ columns: [await col("b2")] });
      await untilWaiting("transactionid");
      expect(await settle(p, 300)).toBe("waiting");
      await held.query("COMMIT");
      expect((await p).status).toBe(200);
    } finally {
      await held.end();
    }
    expect(await ids()).toEqual(["a1", "a2", "a4", "b1"]);
  }, 60_000);
});
