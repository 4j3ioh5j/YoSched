import { describe, it, expect, beforeEach } from "vitest";
import { proposalKey, proposalOf, rowProposalKey } from "../merge-proposal";
import { clearRejections, rejectCells, undoRejections, type RunRejection } from "../merge-rejections";

// Card #648 slice 1: what a file proposes (one tagged key), and rejections remembered per file,
// person and day, each write journaled on its run so Undo restores it by compare-and-set. Clearing
// leaves a tombstone, never a delete (review #3816).

describe("proposal keys", () => {
  it("a shift, an explicit removal and a blank cell never share a key", () => {
    expect(rowProposalKey({ class: "file-only", file: { kind: "shift", shiftTypeId: "N" } })).toBe("shift:N");
    expect(rowProposalKey({ class: "conflict", file: { kind: "none" } })).toBe("none");
    expect(rowProposalKey({ class: "file-blank", file: null })).toBeNull();
    expect(proposalOf({ class: "file-blank", file: null })).toBeNull();
  });
  it("an in-file conflict's option set is its own proposal, in a canonical order", () => {
    const dn = rowProposalKey({ class: "in-file-conflict", file: null, fileOptions: [{ kind: "shift", shiftTypeId: "N" }, { kind: "shift", shiftTypeId: "D" }] });
    const nd = rowProposalKey({ class: "in-file-conflict", file: null, fileOptions: [{ kind: "shift", shiftTypeId: "D" }, { kind: "shift", shiftTypeId: "N" }] });
    const nx = rowProposalKey({ class: "in-file-conflict", file: null, fileOptions: [{ kind: "shift", shiftTypeId: "N" }, { kind: "shift", shiftTypeId: "X" }] });
    expect(dn).toBe("options:D,N");
    expect(nd).toBe(dn);
    expect(nx).not.toBe(dn);
    expect(proposalKey({ kind: "options", values: ["N", null] })).toBe("options:-,N");
    expect(proposalKey({ kind: "options", values: ["N", null] })).not.toBe("none");
  });
});

type Row = { id: string; fileId: string; staffId: string; date: Date; proposalKey: string; yoschedValue: string | null; cleared: boolean; revision: string; runId: string | null };
type Journal = RunRejection & { runId: string };

function fakeTx() {
  const rows = new Map<string, Row>();
  const journal: Journal[] = [];
  let n = 0;
  const k = (fileId: string, staffId: string, date: Date) => `${fileId}|${staffId}|${date.toISOString().slice(0, 10)}`;
  const tx = {
    mergeRejection: {
      // Card #1034: rowsAt reads a box (staff × date span); onlyKeys keeps the exact cells.
      findMany: async (a: { where: { fileId: string; staffId: { in: string[] }; date: { gte: Date; lte: Date } } }) =>
        [...rows.values()].filter((r) => r.fileId === a.where.fileId && a.where.staffId.in.includes(r.staffId) && r.date >= a.where.date.gte && r.date <= a.where.date.lte).map((r) => ({ ...r })),
      upsert: async (a: { where: { fileId_staffId_date: { fileId: string; staffId: string; date: Date } }; update: Partial<Row>; create: Row }) => {
        const w = a.where.fileId_staffId_date;
        const key = k(w.fileId, w.staffId, w.date);
        const was = rows.get(key);
        rows.set(key, was ? { ...was, ...a.update } : { ...a.create, id: `r${++n}` });
        return rows.get(key);
      },
      update: async (a: { where: { id: string }; data: Partial<Row> }) => {
        const [key, r] = [...rows].find(([, x]) => x.id === a.where.id)!;
        rows.set(key, { ...r, ...a.data });
        return rows.get(key);
      },
      delete: async (a: { where: { id: string } }) => {
        const [key] = [...rows].find(([, x]) => x.id === a.where.id)!;
        rows.delete(key);
        return {};
      },
    },
    mergeRunRejection: { createMany: async (a: { data: Journal[] }) => { journal.push(...a.data); return { count: a.data.length }; } },
  };
  const of = (runId: string) => journal.filter((j) => j.runId === runId);
  const at = (staffId: string, date: string) => rows.get(`f1|${staffId}|${date}`);
  return { tx: tx as never, rows, of, at };
}

describe("remembered rejections: write, clear (tombstone) and Undo by compare-and-set", () => {
  let t: ReturnType<typeof fakeTx>;
  beforeEach(() => { t = fakeTx(); });
  const N = { staffId: "a", date: "2027-02-01", proposalKey: "shift:N", yoschedValue: "D" };

  it("reject N, then take the file's X (clears it), then Undo that: the N rejection is back as run 1 left it", async () => {
    await rejectCells(t.tx, "f1", "run1", [N]);
    expect(await clearRejections(t.tx, "f1", "run2", [{ staffId: "a", date: "2027-02-01" }])).toBe(1);
    // A tombstone, never a delete: it carries the clearing run's revision.
    expect(t.at("a", "2027-02-01")).toMatchObject({ cleared: true, revision: "run2", proposalKey: "shift:N" });
    expect(await undoRejections(t.tx, "f1", t.of("run2"))).toEqual({ restored: 1, leftAlone: 0 });
    expect(t.at("a", "2027-02-01")).toMatchObject({ cleared: false, revision: "run1", proposalKey: "shift:N", yoschedValue: "D", runId: "run1" });
    // Undo of run 1 now works too (its revision is current again): nothing is left.
    expect(await undoRejections(t.tx, "f1", t.of("run1"))).toEqual({ restored: 1, leftAlone: 0 });
    expect(t.at("a", "2027-02-01")).toBeUndefined();
  });

  it("a later decision blocks restoring it: reject N, clear (run 2), reject Y (run 3), Undo run 2 leaves it alone", async () => {
    await rejectCells(t.tx, "f1", "run1", [N]);
    await clearRejections(t.tx, "f1", "run2", [{ staffId: "a", date: "2027-02-01" }]);
    await rejectCells(t.tx, "f1", "run3", [{ ...N, proposalKey: "shift:Y" }]);
    expect(await undoRejections(t.tx, "f1", t.of("run2"))).toEqual({ restored: 0, leftAlone: 1 });
    expect(t.at("a", "2027-02-01")).toMatchObject({ cleared: false, revision: "run3", proposalKey: "shift:Y" });
    // Undo of run 3 restores run 2's tombstone, by its revision.
    expect(await undoRejections(t.tx, "f1", t.of("run3"))).toEqual({ restored: 1, leftAlone: 0 });
    expect(t.at("a", "2027-02-01")).toMatchObject({ cleared: true, revision: "run2", proposalKey: "shift:N" });
  });

  it("reject N (run 1), reject X (run 2), Undo run 1: left alone; Undo run 2 puts back run 1's N", async () => {
    await rejectCells(t.tx, "f1", "run1", [N]);
    await rejectCells(t.tx, "f1", "run2", [{ ...N, proposalKey: "shift:X", yoschedValue: "E" }]);
    expect(await undoRejections(t.tx, "f1", t.of("run1"))).toEqual({ restored: 0, leftAlone: 1 });
    expect(t.at("a", "2027-02-01")).toMatchObject({ proposalKey: "shift:X", revision: "run2" });
    expect(await undoRejections(t.tx, "f1", t.of("run2"))).toEqual({ restored: 1, leftAlone: 0 });
    expect(t.at("a", "2027-02-01")).toMatchObject({ proposalKey: "shift:N", yoschedValue: "D", revision: "run1", cleared: false });
  });

  it("clearing touches only live rejections, and a forgotten file is never recreated by Undo", async () => {
    expect(await clearRejections(t.tx, "f1", "run1", [{ staffId: "a", date: "2027-02-01" }])).toBe(0);
    expect(t.of("run1")).toEqual([]);
    await rejectCells(t.tx, "f1", "run2", [N]);
    await clearRejections(t.tx, "f1", "run3", [{ staffId: "a", date: "2027-02-01" }]);
    expect(await clearRejections(t.tx, "f1", "run4", [{ staffId: "a", date: "2027-02-01" }])).toBe(0); // already a tombstone
    expect(await undoRejections(t.tx, null, t.of("run2"))).toEqual({ restored: 0, leftAlone: 1 });
  });
});
