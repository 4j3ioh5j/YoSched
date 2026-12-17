import { describe, it, expect } from "vitest";
import { COLUMN_GONE, columnAnswer, ordinal, parseColumnRemovals, shapeFileColumns, type ColumnLabels } from "../merge-file-columns-list";
import {
  ColumnLedger, columnBatchOf, columnDraftAfter, forgetAfterPairingsClose, forgetRemovedColumns, reconcileColumnDrafts, replyOutcome, saveRouteOf,
  type ColumnRowView,
} from "../merge-pairings-drafts";

// Card #1018 L3b: the Pairings dialog's Columns section, pure parts (the database side is in
// merge-file-columns-db-l3b.test.ts).
const labels: ColumnLabels = {
  staff: new Map([["s1", "AB"]]), shift: new Map([["icu", "ICU"]]), agg: new Map([["a1", "Others"]]), count: new Map([["c1", "Count D"]]),
};
const t = { staffIds: ["s1"], dedIds: ["icu"], aggIds: ["a1"], countIds: ["c1"] };
const at = new Date("2026-12-17T10:00:00Z");

describe("what a remembered row is read as", () => {
  it("names each kind of answer", () => {
    expect(columnAnswer("column", { kind: "staff", staffId: "s1" }, "Z", labels, t)).toBe("AB");
    expect(columnAnswer("column", { kind: "ded", shiftTypeId: "icu" }, "Z", labels, t)).toBe("ICU");
    expect(columnAnswer("column", { kind: "agg", aggId: "a1" }, "Z", labels, t)).toBe("Others");
    expect(columnAnswer("column", { kind: "count", countId: "c1" }, "Z", labels, t)).toBe("Count D");
    expect(columnAnswer("column", { kind: "ignore" }, "Z", labels, t)).toBe("Don't import");
    expect(columnAnswer("date", { nth: 1 }, "DATE", labels, t)).toBe('Dates (the 2nd "DATE" column)');
  });
  it("a target that is gone (or a broken one) is null: the list says it is asked again", () => {
    expect(columnAnswer("column", { kind: "staff", staffId: "gone" }, "Z", labels, t)).toBeNull();
    expect(columnAnswer("column", { kind: "ded", shiftTypeId: "nope" }, "Z", labels, t)).toBeNull();
    expect(columnAnswer("column", null, "Z", labels, t)).toBeNull();
    expect(columnAnswer("date", { nth: -1 }, "DATE", labels, t)).toBeNull();
    expect(columnAnswer("date", {}, "DATE", labels, t)).toBeNull();
  });
  it("ordinals", () => {
    expect([0, 1, 2, 3, 10, 11, 12, 20, 21, 111].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "112th"]);
  });
});

describe("shapeFileColumns", () => {
  const row = (id: string, fileId: string, role: string, header: string, target: unknown) => ({ id, fileId, role, header, normalized: header.toUpperCase(), target, updatedAt: at });
  it("files that remember something, by name; the date row first, then columns by header; gone rows marked", () => {
    const files = [{ id: "f2", name: "Zeta" }, { id: "f1", name: "Alpha" }, { id: "f3", name: "Empty" }];
    const out = shapeFileColumns(files, [
      row("r1", "f1", "column", "ZED", { kind: "staff", staffId: "s1" }),
      row("r2", "f1", "date", "DATE", { nth: 0 }),
      row("r3", "f1", "column", "ICU COL", { kind: "ded", shiftTypeId: "gone" }),
      row("r4", "f2", "column", "NOTE", { kind: "ignore" }),
      row("r5", "f2", "other", "X", {}),
    ], labels, t);
    expect(out.map((f) => f.name)).toEqual(["Alpha", "Zeta"]);
    expect(out[0].columns.map((c) => [c.id, c.role, c.answer, c.gone])).toEqual([
      ["r2", "date", 'Dates (the 1st "DATE" column)', false],
      ["r3", "column", COLUMN_GONE, true],
      ["r1", "column", "AB", false],
    ]);
    expect(out[0].columns[0].nth).toBe(0);
    expect(out[0].columns[1]).not.toHaveProperty("nth");
    expect(out[0].columns[0].updatedAt).toBe(at.toISOString());
    expect(out[1].columns.map((c) => c.id)).toEqual(["r4"]);
  });
});

describe("parseColumnRemovals", () => {
  it("1..max rows, each an id and a date; no row twice", () => {
    expect(parseColumnRemovals([{ id: "a", updatedAt: at.toISOString() }])).toEqual({ ok: true, columns: [{ id: "a", updatedAt: at.toISOString() }] });
    expect(parseColumnRemovals(undefined).ok).toBe(false);
    expect(parseColumnRemovals([]).ok).toBe(false);
    expect(parseColumnRemovals([{ id: "", updatedAt: at.toISOString() }]).ok).toBe(false);
    expect(parseColumnRemovals([{ id: "a", updatedAt: "not a date" }]).ok).toBe(false);
    expect(parseColumnRemovals([{ id: "a" }]).ok).toBe(false);
    expect(parseColumnRemovals([{ id: "a", updatedAt: at.toISOString() }, { id: "a", updatedAt: at.toISOString() }]).ok).toBe(false);
    expect(parseColumnRemovals(Array.from({ length: 1001 }, (_, i) => ({ id: `r${i}`, updatedAt: at.toISOString() }))).ok).toBe(false);
  });
});

describe("column drafts (Remove waits for Save)", () => {
  const r1: ColumnRowView = { id: "r1", role: "column", header: "ZED", normalized: "ZED", updatedAt: "2026-12-17T10:00:00.000Z" };
  const r2: ColumnRowView = { id: "r2", role: "date", header: "DATE", normalized: "DATE", updatedAt: "2026-12-17T10:00:00.000Z" };
  it("Remove keeps the updatedAt the row showed; Undo drops it; the batch is ids + updatedAt", () => {
    let d = columnDraftAfter(new Map(), "f1", r1, true);
    d = columnDraftAfter(d, "f1", r2, true);
    expect(columnBatchOf(d)).toEqual([{ id: "r1", updatedAt: r1.updatedAt }, { id: "r2", updatedAt: r2.updatedAt }]);
    d = columnDraftAfter(d, "f1", r1, false);
    expect([...d.keys()]).toEqual(["r2"]);
  });
  it("after a reload: same updatedAt stays, a gone row is dropped quietly, a moved one is dropped and marked", () => {
    const d = columnDraftAfter(columnDraftAfter(columnDraftAfter(new Map(), "f1", r1, true), "f1", r2, true), "f1", { ...r1, id: "r3" }, true);
    const files = [{ id: "f1", name: "A", columns: [r1, { ...r2, updatedAt: "2026-12-17T11:00:00.000Z" }] }];
    const out = reconcileColumnDrafts(d, files);
    expect([...out.drafts.keys()]).toEqual(["r1"]);
    expect(out.stale).toEqual(["r2"]);
    expect(reconcileColumnDrafts(d, undefined).drafts.size).toBe(0);
  });
  it("a Save with any Remove goes to the new route; Shifts/Staff only keeps /pairings", () => {
    expect(saveRouteOf(0)).toBe("/api/settings/file-merge/pairings");
    expect(saveRouteOf(2)).toBe("/api/settings/file-merge/pairings-columns");
  });
});

describe("ColumnLedger and the reply's outcome", () => {
  const d = (id: string, role: "column" | "date", normalized: string) => ({ id, fileId: "f", role, normalized, updatedAt: "x" });
  it("saved and unknown keep the rows for good; refused drops only that batch; on the way counts", () => {
    const l = new ColumnLedger();
    const a = l.start([d("r1", "column", "ZED")]);
    expect(l.report()).toEqual([{ role: "column", normalized: "ZED" }]);
    l.settle(a, "refused");
    expect(l.report()).toEqual([]);
    const b = l.start([d("r2", "date", "DATE")]);
    l.settle(b, "unknown");
    const c = l.start([d("r3", "column", "NOTE")]);
    l.settle(c, "saved");
    expect(l.report()).toEqual([{ role: "date", normalized: "DATE" }, { role: "column", normalized: "NOTE" }]);
  });
  it("review #7420 W2: a 409's rows count even though the Save is refused; a reload's added, changed and gone rows count", () => {
    const l = new ColumnLedger();
    const v = (id: string, normalized: string, updatedAt: string) => ({ id, role: "column" as const, header: normalized, normalized, updatedAt });
    l.seen([{ id: "f", name: "F", columns: [v("r1", "ZED", "t1"), v("r2", "NOTE", "t1"), v("r3", "KEEP", "t1")] }]);
    expect(l.report()).toEqual([]); // the first load is the baseline
    const a = l.start([d("r1", "column", "ZED")]);
    l.changedElsewhere(["r1"]);
    l.settle(a, "refused");
    expect(l.report()).toEqual([{ role: "column", normalized: "ZED" }]);
    l.seen([{ id: "f", name: "F", columns: [v("r1", "ZED", "t2"), v("r3", "KEEP", "t1"), v("r4", "NEW", "t1")] }]);
    expect(l.report()).toEqual([{ role: "column", normalized: "ZED" }, { role: "column", normalized: "NEW" }, { role: "column", normalized: "NOTE" }]);
    l.changedElsewhere(["nope"]); // unknown id: nothing to name
    expect(l.report()).toHaveLength(3);
  });
  it("replyOutcome: ok saved; a known refusal with a body refused; anything else unknown", () => {
    expect(replyOutcome({ ok: true, status: 200 }, {}, [409])).toBe("saved");
    expect(replyOutcome({ ok: false, status: 409 }, { error: "x" }, [409])).toBe("refused");
    expect(replyOutcome({ ok: false, status: 409 }, null, [409])).toBe("unknown");
    expect(replyOutcome({ ok: false, status: 500 }, { error: "x" }, [409])).toBe("unknown");
  });
});

describe("the Import dialog forgets its own answers for removed rows (review #7416 W2)", () => {
  it("review #7420 W1: a name move and an unrelated column removal in one close both stick", () => {
    const s = { codes: {}, names: {}, columns: { JDOE: { kind: "staff", staffId: "s1" }, NOTE: { kind: "ignore" }, KEEP: { kind: "ignore" } }, dateCols: { Sheet1: 1 } };
    const r = forgetAfterPairingsClose(s, null, [{ kind: "name", normalized: "JDOE" }], [{ role: "column", normalized: "NOTE" }]);
    expect(Object.keys(r.columns)).toEqual(["KEEP"]);
    expect(r.dateCols).toEqual({ Sheet1: 1 });
    expect(forgetAfterPairingsClose(s, null, [], []).columns).toEqual(s.columns);
  });
  it("drops the column choice of each removed header (any spacing/case); a removed date answer drops the date choices", () => {
    const cols = { "Zed ": { kind: "staff" }, NOTE: { kind: "ignore" }, "icu  col": { kind: "ded" } };
    const r = forgetRemovedColumns(cols, { Sheet1: 2 }, [{ role: "column", normalized: "ZED" }, { role: "column", normalized: "ICU COL" }]);
    expect(Object.keys(r.columns)).toEqual(["NOTE"]);
    expect(r.dateCols).toEqual({ Sheet1: 2 });
    expect(forgetRemovedColumns(cols, { Sheet1: 2 }, [{ role: "date", normalized: "DATE" }]).dateCols).toEqual({});
    expect(forgetRemovedColumns(cols, { Sheet1: 2 }, []).columns).toEqual(cols);
  });
});
