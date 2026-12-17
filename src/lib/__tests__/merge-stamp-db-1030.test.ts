import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import ExcelJS from "exceljs";
import { startTestPg, type TestPg } from "./pg-harness";
import { MERGE_SETTINGS_DEFAULTS, type MergeSettings } from "../merge-settings";
import { readStamp, writeStamp, stampValue } from "../xlsx-stamp";
import { patchXlsx } from "../xlsx-patch";

// Card #1030 S3 on a REAL Postgres (a private embedded server; never the live database): an Excel
// export of a named file carries its record's id as a stamp and records EVERY person-day the file
// holds (read back from the file). Importing a file with that stamp marks the export as saved by
// itself, with the stamp's meaning (review #7431): the agreed value is what the file held at
// export, so a later change in YoSched is "yosched-only" and a later edit of the file "file-only".
// Undo is never redone by the stamp; a stamp YoSched does not know changes nothing.

let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const RANGE = { start: "2027-01-04", end: "2027-01-05" };
const USER = { id: "u1", name: "The owner" };
const S: MergeSettings = { ...MERGE_SETTINGS_DEFAULTS };

/** The department's workbook: AB and CD, two days. */
async function workbook(cells: { AB4: string; CD4: string; AB5: string; CD5: string }): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("JAN 2027");
  ws.addRow(["DATE", "AB", "CD"]);
  ws.addRow(["2027-01-04", cells.AB4, cells.CD4]);
  ws.addRow(["2027-01-05", cells.AB5, cells.CD5]);
  return new Uint8Array(await wb.xlsx.writeBuffer());
}

async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SID).shared(() => runInScheduleId(SID, fn));
}
/** As POST /merge/export does: build with a fresh stamp id, then record. */
async function exportFile(bytes: Uint8Array, opts: { fileId?: string | null; layout?: "original" | "yosched"; name?: string; settings?: MergeSettings } = {}) {
  const { runExport } = await import("../merge-export-run");
  const { recordExport } = await import("../merge-export-record");
  return inSchedule(async () => {
    const r = await runExport({
      fileName: opts.name ?? "Shared.xlsx", bytes, range: RANGE, settings: opts.settings ?? S, fileId: opts.fileId === undefined ? "mf" : opts.fileId,
      layout: opts.layout ?? "original", stampId: crypto.randomUUID(), user: USER,
    });
    if (!r.ok) throw new Error(r.error);
    const fin = await recordExport(r, RANGE, S.fileDays);
    if (!fin.ok) throw new Error(fin.error);
    return { bytes: fin.bytes, recorded: fin.recorded, sent: r.sent };
  });
}
async function review(bytes: Uint8Array, fileId = "mf", name = "Shared.xlsx") {
  const { runReview } = await import("../merge-review-run");
  return inSchedule(async () => {
    const r = await runReview({ fileName: name, bytes, range: RANGE, fileId, settings: S, user: USER });
    if (!r.ok) throw new Error(r.error);
    return r.review as { stamp: unknown; rows: { staffId: string; date: string; class: string; sent: unknown }[]; exports: { id: string; stamped?: boolean; cells: number }[]; importKey: string };
  });
}
const classOf = (rv: Awaited<ReturnType<typeof review>>, staff: string, date: string) => rv.rows.find((r) => r.staffId === staff && r.date === date)?.class ?? "same";
const edit = (bytes: Uint8Array, ref: string, text: string) => {
  const p = patchXlsx(bytes, [{ sheet: "JAN 2027", ref, value: text === "" ? { kind: "empty" } : { kind: "text", text } }]);
  if (!p.ok) throw new Error(p.error);
  return p.bytes;
};
const setLive = (staff: string, date: string, shift: string | null) => shift === null
  ? q(`DELETE FROM public.assignments WHERE "staffId" = $1 AND date = $2`, [staff, date])
  : q(`INSERT INTO public.assignments (id, "staffId", date, "shiftTypeId", source, "updatedAt") VALUES (gen_random_uuid()::text, $1, $2, $3, 'manual', now())
       ON CONFLICT ("staffId", date) DO UPDATE SET "shiftTypeId" = EXCLUDED."shiftTypeId", "updatedAt" = now()`, [staff, date, shift]);
const runs = async () => Number((await q(`SELECT count(*) FROM public.merge_runs WHERE direction = 'confirm-export'`)).rows[0].count);
const exportRow = async (id: string) => (await q(`SELECT "confirmMode", "confirmedAt" FROM public.merge_exports WHERE id = $1`, [id])).rows[0];

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  SID = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  await q(`SET search_path = public`);
  await q(`INSERT INTO employment_types (id, name, "updatedAt") VALUES ('et', 'Full time', now())`);
  await q(`INSERT INTO staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES ('s1', 'Ann Baker', 'AB', 'et', now()), ('s2', 'Cy Dunn', 'CD', 'et', now())`);
  await q(`INSERT INTO shift_types (id, name, code, "defaultHours", "updatedAt") VALUES ('d', 'Day', 'D', 8, now()), ('e', 'Evening', 'E', 8, now())`);
  await q(`INSERT INTO staff_eligible_shifts (id, "staffId", "shiftTypeId") VALUES ('el1', 's1', 'd'), ('el2', 's1', 'e'), ('el3', 's2', 'd'), ('el4', 's2', 'e')`);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 60_000);
beforeEach(async () => {
  await q(`DELETE FROM public.merge_runs`);
  await q(`DELETE FROM public.merge_imports`);
  await q(`DELETE FROM public.merge_exports`);
  await q(`DELETE FROM public.merge_baselines`);
  await q(`DELETE FROM public.merge_files`);
  await q(`DELETE FROM public.assignments`);
  await q(`INSERT INTO public.merge_files (id, name, "updatedAt") VALUES ('mf', 'Shared', now()), ('mf2', 'Other', now())`);
  // YoSched: AB D on 01-04, CD D on 01-04. An old agreement Z-like value for CD 01-04 (E).
  await setLive("s1", "2027-01-04", "d");
  await setLive("s2", "2027-01-04", "d");
  await q(`INSERT INTO public.merge_baselines (id, "fileId", "staffId", date, value, revision, "updatedAt") VALUES ('b0', 'mf', 's2', '2027-01-04', 'e', 'r0', now())`);
});

describe("stamped exports on a real database", () => {
  it("records the stamp and every person-day the file holds; R1 + R2: later changes classify one-sided", async () => {
    // The file: AB D (= YoSched, not written), CD E (written to D), 01-05 blank for both (= YoSched).
    const up = await workbook({ AB4: "D", CD4: "E", AB5: "", CD5: "" });
    const ex = await exportFile(up);
    const id = ex.recorded!.id;
    expect(readStamp(ex.bytes)).toEqual({ exportId: id });
    expect(await exportRow(id)).toMatchObject({ confirmMode: "stamp", confirmedAt: null });
    const cells = (await q(`SELECT "staffId", to_char(date, 'YYYY-MM-DD') AS date, value, "baselineRevision" FROM public.merge_export_cells WHERE "exportId" = $1 ORDER BY date, "staffId"`, [id])).rows;
    expect(cells).toEqual([
      { staffId: "s1", date: "2027-01-04", value: "d", baselineRevision: null },
      { staffId: "s2", date: "2027-01-04", value: "d", baselineRevision: "r0" },
      { staffId: "s1", date: "2027-01-05", value: null, baselineRevision: null },
      { staffId: "s2", date: "2027-01-05", value: null, baselineRevision: null },
    ]);

    // After the export: YoSched changes AB 01-04 (D → E); the file gets CD 01-05 = E; nothing else.
    await setLive("s1", "2027-01-04", "e");
    const saved = edit(ex.bytes, "C3", "E");
    expect(readStamp(saved)).toEqual({ exportId: id });

    const rv = await review(saved);
    expect(rv.stamp).toMatchObject({ state: "confirmed", exportId: id, agreed: 4, skipped: 0 });
    expect(classOf(rv, "s1", "2027-01-04")).toBe("yosched-only"); // R1: changed only in YoSched after export
    expect(classOf(rv, "s2", "2027-01-05")).toBe("file-only"); // R2: an unwritten cell edited in the file
    expect(await exportRow(id)).toMatchObject({ confirmMode: "stamp", confirmedAt: expect.any(Date) });
    expect(rv.exports).toEqual([]); // nothing waits for Mark as saved

    // Every later import: already confirmed, no second run.
    expect((await review(saved)).stamp).toMatchObject({ state: "already", exportId: id });
    expect(await runs()).toBe(1);
  }, 60_000);

  it("R2 (leave): a blank kept by 'leave' is recorded and agreed as blank (a blank file cell stays 'file-blank', never imported)", async () => {
    await setLive("s1", "2027-01-05", "d");
    const leave = { ...S, exportBlankCells: "leave" as const };
    const ex = await exportFile(await workbook({ AB4: "D", CD4: "D", AB5: "", CD5: "" }), { settings: leave });
    const v = (await q(`SELECT value FROM public.merge_export_cells WHERE "exportId" = $1 AND "staffId" = 's1' AND date = '2027-01-05'`, [ex.recorded!.id])).rows[0];
    expect(v).toEqual({ value: null });
    const rv = await review(ex.bytes);
    expect(rv.stamp).toMatchObject({ state: "confirmed" });
    expect(classOf(rv, "s1", "2027-01-05")).toBe("file-blank");
    expect((await q(`SELECT value FROM public.merge_baselines WHERE "fileId" = 'mf' AND "staffId" = 's1' AND date = '2027-01-05'`)).rows).toEqual([{ value: null }]);
    // The file fills it later with E: against the agreed blank, that is the file's own change.
    await setLive("s1", "2027-01-05", null);
    expect(classOf(await review(edit(ex.bytes, "B3", "E")), "s1", "2027-01-05")).toBe("file-only");
  }, 60_000);

  it("YoSched's own layout is stamped too, and its snapshot read back from its own columns", async () => {
    const ex = await exportFile(await workbook({ AB4: "E", CD4: "", AB5: "", CD5: "" }), { layout: "yosched" });
    expect(ex.sent?.stampId).toBe(ex.recorded!.id);
    expect(readStamp(ex.bytes)).toEqual({ exportId: ex.recorded!.id });
    const vals = (await q(`SELECT "staffId", to_char(date, 'YYYY-MM-DD') AS date, value FROM public.merge_export_cells WHERE "exportId" = $1 AND date = '2027-01-04' ORDER BY "staffId"`, [ex.recorded!.id])).rows;
    expect(vals).toEqual([{ staffId: "s1", date: "2027-01-04", value: "d" }, { staffId: "s2", date: "2027-01-04", value: "d" }]);
  }, 60_000);

  it("an inherited stamp is replaced; an export of no named file carries none", async () => {
    const first = await exportFile(await workbook({ AB4: "D", CD4: "E", AB5: "", CD5: "" }));
    const again = await exportFile(first.bytes);
    expect(readStamp(again.bytes)).toEqual({ exportId: again.recorded!.id });
    expect(again.recorded!.id).not.toBe(first.recorded!.id);
    const unnamed = await exportFile(first.bytes, { fileId: null });
    expect(unnamed.recorded).toBeNull();
    expect(readStamp(unnamed.bytes)).toBeNull();
  }, 60_000);

  it("a CSV export is recorded as manual (only what it changed), and still waits for Mark as saved", async () => {
    const csv = new TextEncoder().encode("DATE,AB,CD\n2027-01-04,D,E\n2027-01-05,,\n");
    const ex = await exportFile(csv, { name: "Shared.csv" });
    expect(await exportRow(ex.recorded!.id)).toMatchObject({ confirmMode: "manual" });
    expect(ex.recorded!.cells).toBe(1);
    const rv = await review(csv, "mf", "Shared.csv");
    expect(rv.exports.map((e) => e.id)).toEqual([ex.recorded!.id]);
    expect(rv.exports[0]).not.toHaveProperty("stamped");
  }, 60_000);

  it("Undo of the automatic confirmation: never redone by the stamp; listed for Mark as saved; its cells never read as 'sent'", async () => {
    const ex = await exportFile(await workbook({ AB4: "D", CD4: "E", AB5: "", CD5: "" }));
    const id = ex.recorded!.id;
    const rv = await review(ex.bytes);
    expect(rv.stamp).toMatchObject({ state: "confirmed" });
    const { undoMerge } = await import("../merge-undo");
    const u = await inSchedule(() => undoMerge((rv.stamp as { runId: string }).runId, USER, S));
    expect(u).toMatchObject({ ok: true });
    expect(await exportRow(id)).toMatchObject({ confirmMode: "stamp-undone", confirmedAt: null });
    // The baselines are back as they were (CD 01-04 = E r0; nothing else).
    expect((await q(`SELECT "staffId", value, revision FROM public.merge_baselines WHERE "fileId" = 'mf'`)).rows).toEqual([{ staffId: "s2", value: "e", revision: "r0" }]);
    // YoSched changes CD 01-05 so a "sent" note WOULD match a manual export's cell there.
    const after = await review(ex.bytes);
    expect(after.stamp).toEqual({ state: "manual" });
    expect(await runs()).toBe(1);
    expect(after.exports.map((e) => e.id)).toEqual([id]);
    expect(after.exports[0]).toMatchObject({ stamped: true, cells: 4 }); // every day its file held
    expect(after.rows.every((r) => r.sent === null)).toBe(true);
  }, 60_000);

  it("a stamp YoSched no longer has, or of another file, changes nothing", async () => {
    const ex = await exportFile(await workbook({ AB4: "D", CD4: "E", AB5: "", CD5: "" }));
    expect((await review(ex.bytes, "mf2", "Other.xlsx")).stamp).toEqual({ state: "other-file", fileLabel: "Shared" });
    expect(await exportRow(ex.recorded!.id)).toMatchObject({ confirmedAt: null });
    await q(`DELETE FROM public.merge_exports WHERE id = $1`, [ex.recorded!.id]);
    expect((await review(ex.bytes)).stamp).toEqual({ state: "unknown", keptDays: S.fileDays });
    const garbage = writeStamp(await workbook({ AB4: "D", CD4: "D", AB5: "", CD5: "" }), stampValue("x"));
    if (!garbage.ok) throw new Error(garbage.error);
    expect((await review(garbage.bytes)).stamp).toEqual({ state: "unknown", keptDays: S.fileDays });
    expect((await review(await workbook({ AB4: "D", CD4: "D", AB5: "", CD5: "" }))).stamp).toBeNull();
    expect(await runs()).toBe(0);
  }, 60_000);

  it("identity: a renamed stamped file is the stamp's file; once that file is forgotten, the usual rules decide", async () => {
    const { identifyUpload } = await import("../merge-identify");
    const ex = await exportFile(await workbook({ AB4: "D", CD4: "E", AB5: "", CD5: "" }));
    const who = () => inSchedule(() => identifyUpload("Other.xlsx", ex.bytes, S.fileNamePattern, readStamp(ex.bytes)));
    expect(await who()).toMatchObject({ kind: "export", fileId: "mf", name: "Shared", range: RANGE });
    expect(await exportRow(ex.recorded!.id)).toMatchObject({ confirmedAt: null }); // read only
    await q(`DELETE FROM public.merge_files WHERE id = 'mf'`);
    expect(await who()).toEqual({ kind: "name", fileId: "mf2", name: "Other" });
  }, 60_000);

  it("review #7436: a full-year snapshot of 50 people records, confirms and undoes (no query parameter per cell)", async () => {
    const YEAR = { start: "2027-01-01", end: "2027-12-31" };
    const staff = Array.from({ length: 50 }, (_, i) => `sx${String(i + 1).padStart(2, "0")}`);
    await q(`INSERT INTO staff (id, name, initials, "employmentTypeId", "updatedAt") SELECT id, 'Person ' || id, upper(id), 'et', now() FROM unnest($1::text[]) AS id`, [staff]);
    try {
      const days: string[] = [];
      for (let t = Date.parse(`${YEAR.start}T00:00:00Z`); t <= Date.parse(`${YEAR.end}T00:00:00Z`); t += 86_400_000) days.push(new Date(t).toISOString().slice(0, 10));
      // Half the people already have an agreed value on every day (revision r-old); the rest have none.
      await q(`INSERT INTO public.merge_baselines (id, "fileId", "staffId", date, value, revision, "updatedAt")
               SELECT gen_random_uuid()::text, 'mf', s, d::date, 'e', 'r-old', now() FROM unnest($1::text[]) AS s, generate_series('2027-01-01'::date, '2027-12-31'::date, '1 day') AS d`, [staff.slice(0, 25)]);
      const cells = staff.flatMap((s, i) => days.map((date) => ({ staffId: s, date, value: (i + date.length) % 3 === 0 ? null : "d", baselineRevision: i < 25 ? "r-old" : null })));
      expect(cells.length).toBe(50 * 365);
      const { recordExport } = await import("../merge-export-record");
      const stampId = crypto.randomUUID();
      const bytes = writeStamp(await workbook({ AB4: "D", CD4: "D", AB5: "", CD5: "" }), stampValue(stampId));
      if (!bytes.ok) throw new Error(bytes.error);
      const rec = await inSchedule(() => recordExport({ ok: true, bytes: bytes.bytes, name: "Shared.xlsx", mime: "x", layout: "original", sent: { fileId: "mf", layout: "original", cells, stampId } }, YEAR, S.fileDays));
      expect(rec).toMatchObject({ ok: true, recorded: { id: stampId, cells: 18_250 } });
      expect(Number((await q(`SELECT count(*) FROM public.merge_export_cells WHERE "exportId" = $1`, [stampId])).rows[0].count)).toBe(18_250);

      const { confirmExport } = await import("../merge-confirm");
      const c = await inSchedule(() => confirmExport(stampId, USER, { auto: true }));
      expect(c).toMatchObject({ ok: true, agreed: 18_250, skipped: [] });
      const runId = (c as { runId: string }).runId;
      const agreed = async () => (await q(`SELECT revision, count(*)::int AS n FROM public.merge_baselines WHERE "fileId" = 'mf' AND "staffId" LIKE 'sx%' GROUP BY revision ORDER BY revision`)).rows;
      expect(await agreed()).toEqual([{ revision: runId, n: 18_250 }]);

      const { undoMerge } = await import("../merge-undo");
      const u = await inSchedule(() => undoMerge(runId, USER, S));
      expect(u).toMatchObject({ ok: true, state: "full", agreedLeftAlone: 0 });
      // Back exactly as before: 25 people × 365 days at r-old, the others with none.
      expect(await agreed()).toEqual([{ revision: "r-old", n: 25 * 365 }]);
      expect(await exportRow(stampId)).toMatchObject({ confirmMode: "stamp-undone", confirmedAt: null });
    } finally {
      await q(`DELETE FROM public.merge_baselines WHERE "staffId" LIKE 'sx%'`);
      await q(`DELETE FROM staff WHERE id = ANY($1::text[])`, [staff]);
    }
  }, 180_000);

  it("Show without a review first (stage) confirms the stamp once, before its own snapshot", async () => {
    const ex = await exportFile(await workbook({ AB4: "D", CD4: "E", AB5: "", CD5: "" }));
    const { stageMerge } = await import("../merge-stage");
    const { runReview } = await import("../merge-review-run");
    // The key comes from a review that does not settle (no user: as an older page would compute it).
    const key = await inSchedule(async () => {
      const r = await runReview({ fileName: "Shared.xlsx", bytes: ex.bytes, range: RANGE, fileId: "mf", settings: S });
      if (!r.ok) throw new Error(r.error);
      return r.review.importKey as string;
    });
    expect(await runs()).toBe(0);
    await inSchedule(() => stageMerge({ fileName: "Shared.xlsx", bytes: ex.bytes, range: RANGE, fileId: "mf", settings: S, importKey: key, stageKey: "k1", newFileName: null, user: USER }));
    expect(await runs()).toBe(1);
    expect(await exportRow(ex.recorded!.id)).toMatchObject({ confirmedAt: expect.any(Date) });
  }, 60_000);

  it("two imports at once confirm it once", async () => {
    const ex = await exportFile(await workbook({ AB4: "D", CD4: "E", AB5: "", CD5: "" }));
    const [a, b] = await Promise.all([review(ex.bytes), review(ex.bytes)]);
    expect([a.stamp, b.stamp].map((s) => (s as { state: string }).state).sort()).toEqual(["already", "confirmed"]);
    expect(await runs()).toBe(1);
  }, 60_000);
});
