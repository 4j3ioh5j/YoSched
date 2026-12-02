import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #648 slice 6: with "Prefer the file's value", the input bundle carries each file value still
// waiting on the schedule as its own field (fileProposals), never as a request. Only when the caller
// asks for it, only the current upload of each file, only undecided cells, and never a partial set.

const db = vi.hoisted(() => ({
  settings: null as Record<string, unknown> | null,
  imports: [] as Record<string, unknown>[],
  cells: [] as Record<string, unknown>[],
  cellCalls: [] as { where: Record<string, unknown>; take?: number }[],
}));
const D = (s: string) => new Date(s + "T00:00:00Z");

vi.mock("@/lib/pay-periods-server", () => ({ getPayPeriods: async () => [] }));
vi.mock("@/lib/prisma", () => {
  const empty = { findMany: async () => [], findFirst: async () => null, findUnique: async () => null };
  const shiftType = { findMany: async () => [{ id: "D", code: "D" }, { id: "N", code: "N" }] };
  const mergeSettings = { findUnique: async () => db.settings };
  const mergeImport = { findMany: async () => db.imports };
  const mergePendingCell = {
    findMany: async (a: { where: Record<string, unknown>; take?: number }) => { db.cellCalls.push(a); return db.cells; },
  };
  const prisma = new Proxy({ shiftType, mergeSettings, mergeImport, mergePendingCell } as Record<string, unknown>, { get: (t, k: string) => t[k] ?? empty });
  return { prisma };
});

import { buildAutoScheduleInput } from "../build-auto-schedule-input";
import { FILE_PREFS_MAX } from "../file-preferences";

const PPS = [{ startDate: D("2026-12-06"), endDate: D("2026-12-19"), targetHours: 80 }];
const build = (fileProposals?: boolean) => buildAutoScheduleInput("2026-12-06", "2026-12-19", { payPeriods: PPS as never, fileProposals });
const imp = (id: string, generation: number, fileGeneration: number) => ({ id, fileId: `f-${id}`, generation, file: { name: id, importGeneration: fileGeneration } });
const cell = (id: string, staffId: string, date: string, shift: string | null) => ({
  id, staffId, date: D(date),
  proposal: shift ? { kind: "shift", id: shift } : { kind: "none" }, proposalKey: shift ? `shift:${shift}` : "none",
});

beforeEach(() => {
  db.settings = { id: "default", fileProposalMode: "prefer" };
  db.imports = [imp("i1", 2, 2), imp("old", 1, 2)];
  db.cells = [cell("c1", "s1", "2026-12-08", "N"), cell("c2", "s2", "2026-12-09", null)];
  db.cellCalls = [];
});

describe("file preferences in the input bundle (card #648 slice 6)", () => {
  it("a caller that does not ask gets none, and nothing is read", async () => {
    const input = await build();
    expect(db.cellCalls).toEqual([]);
    expect("fileProposals" in input).toBe(false);
    expect("inputNotes" in input).toBe(false);
  });

  it("ignore until approved (the default): none, and nothing is read", async () => {
    db.settings = null;
    const input = await build(true);
    expect(db.cellCalls).toEqual([]);
    expect("fileProposals" in input).toBe(false);
  });

  it("prefer: the undecided cells of each file's current upload in the scheduled days", async () => {
    const input = await build(true);
    expect(db.cellCalls).toHaveLength(1);
    const w = db.cellCalls[0].where as { importId: { in: string[] }; status: string; date: { gte: Date; lte: Date } };
    expect(w.importId.in).toEqual(["i1"]);
    expect(w.status).toBe("pending");
    expect(w.date.gte.toISOString().slice(0, 10)).toBe("2026-12-06");
    expect(w.date.lte.toISOString().slice(0, 10)).toBe("2026-12-19");
    expect(db.cellCalls[0].take).toBe(FILE_PREFS_MAX + 1);
    expect(input.fileProposals).toEqual([
      { staffId: "s1", date: "2026-12-08", shiftTypeId: "N" },
      { staffId: "s2", date: "2026-12-09", shiftTypeId: null },
    ]);
    expect(input.inputNotes).toEqual(["File values preferred: 2."]);
    expect(input.scheduleRequests).toEqual([]);
  });

  it("no current upload: nothing is read", async () => {
    db.imports = [imp("old", 1, 2)];
    const input = await build(true);
    expect(db.cellCalls).toEqual([]);
    expect(input.fileProposals).toBeUndefined();
  });

  it("files that disagree are counted in the note", async () => {
    db.cells = [cell("c1", "s1", "2026-12-08", "N"), cell("c3", "s1", "2026-12-08", "D")];
    const input = await build(true);
    expect(input.fileProposals).toEqual([]);
    expect(input.inputNotes).toEqual(["File values preferred: 0; not used because the files disagree: 2."]);
  });

  it("more than the limit: none are used (never a partial set), and the note says so", async () => {
    db.cells = Array.from({ length: FILE_PREFS_MAX + 1 }, (_, i) => cell(`c${i}`, `s${i}`, "2026-12-08", "N"));
    const input = await build(true);
    expect(input.fileProposals).toBeUndefined();
    expect(input.inputNotes).toEqual([`File values not used: more than ${FILE_PREFS_MAX} are waiting.`]);
  });
});
