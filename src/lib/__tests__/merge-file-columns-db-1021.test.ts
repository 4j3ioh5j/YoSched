import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { NextResponse } from "next/server";
import { startTestPg, type TestPg } from "./pg-harness";
import ExcelJS from "exceljs";
import { MERGE_SETTINGS_DEFAULTS, readLimitsFrom, type MergeSettings } from "../merge-settings";
import { headerSignature } from "../merge-layouts";
import { readCatalog, appliedMigrations, buildPayload, replaceAll, type Db } from "../backup/engine";
import { linkedLogins, reconcileLogins } from "../backup/logins-restore";
import { topoOrder } from "../backup/tables";
import { needsAnswer } from "../merge-show-now";

// Card #1021 on a REAL Postgres (a private embedded server; never the live database), end to end
// through runReview and stageMerge with real CSV files. A Settings editor's Show remembers every
// column answer and the date column for the named file; the next upload asks only about a header
// it has not seen answered. Precedence per header: the upload > the file's memory > a saved layout.

const st = vi.hoisted(() => ({ editor: true }));
vi.mock("@/lib/auth-guard", () => ({
  getSession: async (required?: string) => {
    if (required === "settings:edit" && !st.editor) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
    return { error: null, loginId: "l1", actor: { loginId: "l1", sv: 0, ep: "e" } };
  },
}));

let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const RANGE = { start: "2027-01-04", end: "2027-01-05" };
const USER = { id: "u1", name: "The owner" };
const csv = (s: string) => new TextEncoder().encode(s);
// ICU COL, ZED and NOTE match nothing by themselves.
const FILE1 = "DATE,AB,ICU COL,ZED,NOTE\n2027-01-04,D,AB,E,hello\n2027-01-05,E,,D,\n";
const ANSWERS1 = { "ICU COL": { kind: "ded", shiftTypeId: "icu" }, ZED: { kind: "staff", staffId: "s2" }, NOTE: { kind: "ignore" } };

async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SID).shared(() => runInScheduleId(SID, fn));
}
type Up = { fileId: string; text?: string; bytes?: Uint8Array; fileName?: string; settings?: MergeSettings; columns?: Record<string, unknown>; dateCols?: Record<string, number> };
const base = (u: Up) => ({ fileName: u.fileName ?? "Shared.csv", bytes: u.bytes ?? csv(u.text!), range: RANGE, fileId: u.fileId, settings: u.settings ?? MERGE_SETTINGS_DEFAULTS, columns: u.columns, dateCols: u.dateCols });
async function review(u: Up) {
  const { runReview } = await import("../merge-review-run");
  const r = await inSchedule(() => runReview({ ...base(u), mayRemember: true }));
  if (!r.ok) throw new Error(r.error);
  return r.review as Record<string, unknown> & { unmatched: { header: string }[]; headers: { sheet: string; dateCols: number[]; headers: string[] }[]; sheets: { name: string; dateCol: number; }[]; resolvedDateCols: Record<string, number>; compared: boolean; importKey: string; remembersColumns?: boolean };
}
let keyN = 0;
async function show(u: Up, opts: { mayRemember?: boolean; importKey?: string } = {}) {
  const rv = await review(u);
  const { stageMerge } = await import("../merge-stage");
  return inSchedule(() => stageMerge({ ...base(u), importKey: opts.importKey ?? rv.importKey, stageKey: `k${++keyN}`, newFileName: null, user: USER, mayRemember: opts.mayRemember ?? true }));
}
const memory = async (fileId: string) => (await q(`SELECT role, header, normalized, target FROM public.merge_file_columns WHERE "fileId" = $1 ORDER BY role, normalized`, [fileId])).rows;
const unmatched = (rv: { unmatched: { header: string }[] }) => [...new Set(rv.unmatched.map((u) => u.header))].sort();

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
  st.editor = true;
  await q(`DELETE FROM public.merge_imports`);
  await q(`DELETE FROM public.merge_layouts`);
  await q(`DELETE FROM public.merge_staff_aliases`);
  await q(`DELETE FROM public.merge_files`);
  await q(`INSERT INTO public.merge_files (id, name, "updatedAt") VALUES ('mf', 'Shared', now()), ('mf2', 'Two dates', now())`);
  await q(`UPDATE public.shift_types SET "dedicatedColumn" = true WHERE id = 'icu'`);
});

describe("a named file remembers its column answers on Show (card #1021)", () => {
  it("the first upload asks the three columns; Show remembers them; the next upload with one header renamed asks only that one", async () => {
    const first = await review({ fileId: "mf", text: FILE1 });
    expect(first.remembersColumns).toBe(true);
    expect(unmatched(first)).toEqual(["ICU COL", "NOTE", "ZED"]);
    expect(await show({ fileId: "mf", text: FILE1, columns: ANSWERS1 })).toMatchObject({ ok: true });
    expect(await memory("mf")).toEqual([
      { role: "column", header: "ICU COL", normalized: "ICU COL", target: { kind: "ded", shiftTypeId: "icu" } },
      { role: "column", header: "NOTE", normalized: "NOTE", target: { kind: "ignore" } },
      { role: "column", header: "ZED", normalized: "ZED", target: { kind: "staff", staffId: "s2" } },
    ]);
    // The same file again: nothing is asked.
    expect(unmatched(await review({ fileId: "mf", text: FILE1 }))).toEqual([]);
    // One header changed: only it is asked; the others keep their answers.
    const renamed = await review({ fileId: "mf", text: FILE1.replace("NOTE", "NOTES") });
    expect(unmatched(renamed)).toEqual(["NOTES"]);
    // Another file has its own memory.
    expect(unmatched(await review({ fileId: "mf2", text: FILE1 }))).toEqual(["ICU COL", "NOTE", "ZED"]);
  }, 60_000);

  it("a later Show changes an answer; the upload's own choice beats the memory", async () => {
    await show({ fileId: "mf", text: FILE1, columns: ANSWERS1 });
    const rv = await review({ fileId: "mf", text: FILE1, columns: { ZED: { kind: "ignore" } } });
    expect(unmatched(rv)).toEqual([]);
    await show({ fileId: "mf", text: FILE1, columns: { ZED: { kind: "ignore" } } });
    expect((await memory("mf")).find((r) => r.normalized === "ZED")?.target).toEqual({ kind: "ignore" });
  }, 60_000);

  it("the file's memory beats a saved layout of the same headers (review #7281 W2)", async () => {
    await show({ fileId: "mf", text: FILE1, columns: ANSWERS1 });
    await q(`INSERT INTO public.merge_layouts (id, name, "headerSignature", columns, "updatedAt") VALUES ('l1', 'Old', $1, $2, now())`,
      [headerSignature(["DATE", "AB", "ICU COL", "ZED", "NOTE"]), JSON.stringify({ ZED: { kind: "ignore" }, "ICU COL": { kind: "ignore" } })]);
    const { loadMergeData, computeReview } = await import("../merge-review-run");
    const { readScheduleFile } = await import("../merge-file-read");
    const read = await readScheduleFile("Shared.csv", csv(FILE1), readLimitsFrom(MERGE_SETTINGS_DEFAULTS));
    if (!read.ok) throw new Error(read.error);
    const c = await inSchedule(async () => {
      const { prisma } = await import("@/lib/prisma");
      const snap = await prisma.$transaction((tx) => loadMergeData(tx, { range: RANGE, fileId: "mf" }, []));
      return computeReview({ ...base({ fileId: "mf", text: FILE1 }) }, read.sheets, "h", snap, { defaults: true });
    });
    if (!c.ok) throw new Error(c.error);
    const targets = Object.fromEntries(c.match.sheets[0].columns.map((x) => [x.header, x.target]));
    expect(targets).toMatchObject({ ZED: { kind: "staff", staffId: "s2" }, "ICU COL": { kind: "ded", shiftTypeId: "icu" }, NOTE: { kind: "ignore" } });
    expect(c.review.layout).toMatchObject({ source: "saved", why: "one", name: "Old" });
  }, 60_000);

  it("a saved layout still applies beside this upload's choices (before, any choice set it aside)", async () => {
    await q(`INSERT INTO public.merge_layouts (id, name, "headerSignature", columns, "updatedAt") VALUES ('l1', 'Old', $1, $2, now())`,
      [headerSignature(["DATE", "AB", "ICU COL", "ZED", "NOTE"]), JSON.stringify({ "ICU COL": { kind: "ded", shiftTypeId: "icu" }, NOTE: { kind: "ignore" } })]);
    expect(unmatched(await review({ fileId: "mf", text: FILE1 }))).toEqual(["ZED"]);
    expect(unmatched(await review({ fileId: "mf", text: FILE1, columns: { ZED: { kind: "staff", staffId: "s2" } } }))).toEqual([]);
  }, 60_000);

  it("a remembered answer whose target is gone is asked again, alone (review #7281 N)", async () => {
    await show({ fileId: "mf", text: FILE1, columns: ANSWERS1 });
    await q(`UPDATE public.shift_types SET "dedicatedColumn" = false WHERE id = 'icu'`);
    expect(unmatched(await review({ fileId: "mf", text: FILE1 }))).toEqual(["ICU COL"]);
  }, 60_000);

  it("without Settings › edit, a Show remembers nothing (the dialog says 'This merge only')", async () => {
    expect(await show({ fileId: "mf", text: FILE1, columns: ANSWERS1 }, { mayRemember: false })).toMatchObject({ ok: true });
    expect(await memory("mf")).toEqual([]);
  }, 60_000);

  it("a refused Show remembers nothing (same transaction)", async () => {
    expect(await show({ fileId: "mf", text: FILE1, columns: ANSWERS1 }, { importKey: "v2:stale" })).toMatchObject({ ok: false, status: 409 });
    expect(await memory("mf")).toEqual([]);
  }, 60_000);

  it("a Show that names a new file remembers for the file it makes", async () => {
    const rv = await review({ fileId: "", text: FILE1, columns: ANSWERS1 });
    const { stageMerge } = await import("../merge-stage");
    const r = await inSchedule(() => stageMerge({ ...base({ fileId: "", text: FILE1, columns: ANSWERS1 }), fileId: null, importKey: rv.importKey, stageKey: `k${++keyN}`, newFileName: "Brand new", user: USER, mayRemember: true }));
    expect(r).toMatchObject({ ok: true });
    expect((await memory((r as { fileId: string }).fileId)).map((x) => x.normalized)).toEqual(["ICU COL", "NOTE", "ZED"]);
  }, 60_000);
});

describe("the date column is remembered per file (card #1021, review #7281 W1)", () => {
  // Two date columns, both "DATE": only the second holds the range's dates.
  const TWO = "DATE,AB,DATE\n2027-02-01,D,2027-01-04\n2027-02-02,E,2027-01-05\n";
  it("asked on the first upload; after Show, the next upload resolves it, needs no answer, and its Show goes through", async () => {
    const first = await review({ fileId: "mf2", text: TWO });
    expect(first.compared).toBe(false);
    const sheet = first.headers[0].sheet;
    expect(first.headers[0].dateCols).toEqual([0, 2]);
    expect(first.resolvedDateCols).toEqual({});
    // The other DATE column is then a column of its own: Don't import.
    expect(await show({ fileId: "mf2", text: TWO, dateCols: { [sheet]: 2 }, columns: { DATE: { kind: "ignore" } } })).toMatchObject({ ok: true });
    expect(await memory("mf2")).toEqual([
      { role: "column", header: "DATE", normalized: "DATE", target: { kind: "ignore" } },
      { role: "date", header: "DATE", normalized: "DATE", target: { nth: 1 } },
    ]);
    const again = await review({ fileId: "mf2", text: TWO });
    expect(again.resolvedDateCols).toEqual({ [sheet]: 2 });
    expect(again.compared).toBe(true);
    expect(again.sheets[0].dateCol).toBe(2);
    expect(unmatched(again)).toEqual([]);
    expect(needsAnswer(again as never, { codes: {}, names: {}, dateCols: {} })).toMatchObject({ dateColumns: 0, nothingCompared: false, columns: 0 });
    // The page sends no date choice of its own; the Show re-resolves it and agrees with the review.
    expect(await show({ fileId: "mf2", text: TWO })).toMatchObject({ ok: true });
    // The upload's own choice still wins over the memory (column 0 holds February: nothing in range).
    await expect(review({ fileId: "mf2", text: TWO, dateCols: { [sheet]: 0 } })).rejects.toThrow(/no dated rows in the chosen dates/);
  }, 60_000);
});

describe("the remembered date column across sheets (card #1022 W1, review #7287)", () => {
  // DATE and FECHA are both date headers. Sheet One has DATE + FECHA (no second DATE), so a memory
  // of "the second DATE" does not resolve it: One asks. Sheet Two has DATE, DATE: the memory resolves
  // it to its second DATE (January); its first DATE holds February.
  const SETTINGS: MergeSettings = { ...MERGE_SETTINGS_DEFAULTS, dateHeaders: ["DATE", "FECHA"] };
  async function book(): Promise<Uint8Array> {
    const w = new ExcelJS.Workbook();
    const one = w.addWorksheet("One");
    for (const r of [["DATE", "AB", "FECHA"], ["2027-01-04", "D", "2027-01-04"], ["2027-01-05", "E", "2027-01-05"]]) one.addRow(r);
    const two = w.addWorksheet("Two");
    for (const r of [["DATE", "AB", "DATE"], ["2027-02-01", "D", "2027-01-04"], ["2027-02-02", "E", "2027-01-05"]]) two.addRow(r);
    return new Uint8Array(await w.xlsx.writeBuffer());
  }
  it("choosing One's first DATE while Two resolves the second DATE remembers no date: Two keeps its column", async () => {
    const bytes = await book();
    const up = { fileId: "mf2", fileName: "Two dates.xlsx", bytes, settings: SETTINGS };
    await q(`INSERT INTO public.merge_file_columns (id, "fileId", role, header, normalized, target, "updatedAt") VALUES ('d1', 'mf2', 'date', 'DATE', 'DATE', '{"nth": 1}', now())`);
    const first = await review(up);
    expect(first.resolvedDateCols).toEqual({ Two: 2 });
    // One asks; the answer is its first DATE (DATE, nth 0): it disagrees with Two's (DATE, nth 1).
    expect(await show({ ...up, dateCols: { One: 0 }, columns: { FECHA: { kind: "ignore" }, DATE: { kind: "ignore" } } })).toMatchObject({ ok: true });
    expect((await memory("mf2")).filter((r) => r.role === "date")).toEqual([{ role: "date", header: "DATE", normalized: "DATE", target: { nth: 1 } }]);
    // Before #1022 the memory became (DATE, nth 0) and Two silently moved to its February column.
    const again = await review(up);
    expect(again.resolvedDateCols).toEqual({ Two: 2 });
  }, 60_000);
  it("the mirror case: One resolves from memory (FECHA), Two asks; Two's answer disagrees, so FECHA stays", async () => {
    const bytes = await book();
    const up = { fileId: "mf2", fileName: "Two dates.xlsx", bytes, settings: SETTINGS };
    await q(`INSERT INTO public.merge_file_columns (id, "fileId", role, header, normalized, target, "updatedAt") VALUES ('d1', 'mf2', 'date', 'FECHA', 'FECHA', '{"nth": 0}', now())`);
    const first = await review(up);
    expect(first.resolvedDateCols).toEqual({ One: 2 });
    expect(await show({ ...up, dateCols: { Two: 2 }, columns: { FECHA: { kind: "ignore" }, DATE: { kind: "ignore" } } })).toMatchObject({ ok: true });
    expect((await memory("mf2")).filter((r) => r.role === "date")).toEqual([{ role: "date", header: "FECHA", normalized: "FECHA", target: { nth: 0 } }]);
  }, 60_000);
});

describe("backups and Settings (card #1021)", () => {
  const asDb = (): Db => ({
    query: async <T,>(sql: string, ...params: unknown[]) => (await pg.admin.query(sql, params)).rows as T[],
    exec: async (sql: string, ...params: unknown[]) => (await pg.admin.query(sql, params)).rowCount ?? 0,
  });
  const plain = { reveal: (s: string) => s, protect: (s: string) => s };
  it("a backup carries the remembered columns (after their file) and a restore puts them back", async () => {
    await show({ fileId: "mf", text: FILE1, columns: ANSWERS1 });
    const d = asDb();
    const catalog = await readCatalog(d);
    const order = topoOrder(catalog);
    expect(order.indexOf("merge_files")).toBeLessThan(order.indexOf("merge_file_columns"));
    const payload = await buildPayload(d, catalog, await appliedMigrations(d), plain, { appVersion: "t", createdAt: new Date().toISOString() });
    expect(payload.tables.merge_file_columns).toHaveLength(3);
    await q(`DELETE FROM public.merge_file_columns`);
    await q("BEGIN");
    try {
      const before = await linkedLogins(d);
      await replaceAll(d, catalog, payload, plain, async () => {}, () => reconcileLogins(d, before, {}));
      await q("COMMIT");
    } catch (e) { await q("ROLLBACK"); throw e; }
    expect((await memory("mf")).map((r) => r.normalized)).toEqual(["ICU COL", "NOTE", "ZED"]);
  }, 60_000);

  it("Forget columns (Settings › File merge): editors only; only that file's memory goes; its next upload asks again", async () => {
    await show({ fileId: "mf", text: FILE1, columns: ANSWERS1 });
    await show({ fileId: "mf2", text: FILE1, columns: ANSWERS1 });
    const { DELETE } = await import("@/app/api/settings/file-merge/files/[id]/columns/route");
    const { GET } = await import("@/app/api/settings/file-merge/files/route");
    const { runInScheduleId } = await import("@/lib/schedule-context");
    const forget = (id: string) => runInScheduleId(SID, () => DELETE(new Request("http://x/"), { params: Promise.resolve({ id }) }));
    const listed = async () => ((await (await runInScheduleId(SID, () => GET())).json()) as { files: { id: string; columnCount: number }[] }).files;
    expect((await listed()).find((f) => f.id === "mf")?.columnCount).toBe(3);
    st.editor = false;
    expect((await forget("mf")).status).toBe(403);
    expect(await memory("mf")).toHaveLength(3);
    st.editor = true;
    const r = await forget("mf");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, forgotten: 3 });
    expect(await memory("mf")).toEqual([]);
    expect(await memory("mf2")).toHaveLength(3);
    expect((await listed()).find((f) => f.id === "mf")?.columnCount).toBe(0);
    expect(unmatched(await review({ fileId: "mf", text: FILE1 }))).toEqual(["ICU COL", "NOTE", "ZED"]);
    expect((await forget("nope")).status).toBe(404);
  }, 60_000);

  it("forgetting the file deletes its memory with it (cascade)", async () => {
    await show({ fileId: "mf", text: FILE1, columns: ANSWERS1 });
    await q(`DELETE FROM public.merge_files WHERE id = 'mf'`);
    expect(await memory("mf")).toEqual([]);
  }, 60_000);
});
