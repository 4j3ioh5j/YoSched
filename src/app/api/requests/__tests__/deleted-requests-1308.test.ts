import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { db, at, ymd } from "@/lib/__tests__/fake-prisma";
import type { ApprovalDecision, RippleCell } from "@/lib/request-approval-outcome";

// Card #1308: deleting a request records it in the same transaction, and Restore brings it back from
// that record. The approval's own decision is stubbed (`ctl.outcome`); its writes, the guard for
// finished months and the rollback are real here.

const ctl = vi.hoisted(() => ({ outcome: null as unknown as ApprovalDecision, permissions: [] as string[], userId: "u1" }));

vi.mock("@/lib/auth-guard", () => ({
  getSession: async (needed: string) => ctl.permissions.includes(needed)
    ? { error: null, session: { user: { id: ctl.userId } }, userId: ctl.userId, permissions: ctl.permissions, staffId: null }
    : { error: new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }) },
}));
vi.mock("@/lib/prisma", async () => ({ prisma: (await import("@/lib/__tests__/fake-prisma")).prisma }));
vi.mock("@/lib/request-sync", () => ({ syncRequestApprovals: async () => [], syncRequestApprovalsAfterCommit: async () => [] }));
vi.mock("@/lib/request-approval-resolve", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/request-approval-resolve")>();
  const { prisma } = await import("@/lib/__tests__/fake-prisma");
  return {
    ApprovalRetry: real.ApprovalRetry,
    resolveApproval: async (_r: unknown, _p: string, _u: string | null, finish: (tx: unknown, o: ApprovalDecision, ripple: RippleCell[] | null) => Promise<unknown>) =>
      prisma.$transaction(async (tx) => {
        const outcome = ctl.outcome;
        if (outcome.ok) for (const w of outcome.writes) {
          const cell = { shiftTypeId: w.shiftTypeId!, source: w.source };
          await tx.assignment.upsert({ where: { staffId_date: { staffId: w.staffId, date: at(w.date) } }, update: cell, create: { staffId: w.staffId, date: at(w.date), ...cell } });
        }
        return { outcome, result: await finish(tx, outcome, null), range: { start: "2027-01-01", end: "2027-02-28", pad: 1 } };
      }),
  };
});

import { DELETE } from "../[id]/route";
import { PUT } from "../[id]/restore/route";

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const del = (id: string) => DELETE({} as NextRequest, ctx(id));
const put = (id: string, body: unknown) => PUT({ json: async () => body } as unknown as NextRequest, ctx(id));
const restore = (id: string, deletionId = db.deleted.find((d) => d.id === id)?.deletionId) => put(id, { fromDeleted: deletionId });
const placed = (...writes: [staffId: string, date: string, shiftTypeId: string][]): ApprovalDecision =>
  ({ ok: true, writes: writes.map(([staffId, date, shiftTypeId]) => ({ staffId, date, shiftTypeId, source: "request" })), warnings: [], ring: 1 });
const grid = () => db.rows.map((r) => `${r.staffId} ${ymd(r.date)} ${r.shiftTypeId}`).sort();

const FEB = "2027-02-10";
const STAMP = new Date("2027-01-20T10:00:00Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-02-02T12:00:00Z") });
  db.reset();
  ctl.permissions = ["schedule:edit", "requests:view"];
  ctl.userId = "u1";
  ctl.outcome = placed(["s1", FEB, "orc"]);
  db.prefs = { id: "p", timeZone: "UTC", requestArchiveDays: 0 };
  db.shifts = [{ id: "orc", code: "ORC", color: null, isOffShift: false }, { id: "or", code: "OR", color: null, isOffShift: false }, { id: "off", code: "X", color: null, isOffShift: true }];
});
afterEach(() => vi.useRealTimers());

const approved = (over: Partial<Parameters<typeof db.seedRequest>[0]> = {}) => db.seedRequest({
  id: "r1", staffId: "s1", startDate: FEB, endDate: FEB, kind: "REQUEST_SHIFT", shiftTypeIds: ["orc"], status: "approved", autoApproved: true,
  approvedAt: STAMP, approvedBy: "u7", notes: "please", source: "staff", strength: "soft", ...over,
});

describe("deleting a request records it", () => {
  it("every field, the status it had, and who deleted it", async () => {
    const row: Record<string, unknown> = { ...approved() };
    delete row.flaggedAt;
    delete row.flaggedReason;
    db.seed([{ staffId: "s1", date: FEB, shiftTypeId: "orc", source: "request" }]);
    ctl.userId = "u2";
    expect((await del("r1")).status).toBe(200);
    expect(db.requests).toEqual([]);
    expect(grid()).toEqual([]);
    expect(db.deleted).toEqual([{ ...row, deletionId: expect.any(String), deletedAt: new Date(), deletedBy: "u2" }]);
  });
  it("when the record can't be written the request and its shift stay", async () => {
    approved();
    db.seed([{ staffId: "s1", date: FEB, shiftTypeId: "orc", source: "request" }]);
    db.failDeletedWrite = true;
    await expect(del("r1")).rejects.toThrow("could not be written");
    expect(db.requests.map((r) => r.id)).toEqual(["r1"]);
    expect(grid()).toEqual([`s1 ${FEB} orc`]);
  });
});

describe("Restore from the record", () => {
  it("brings an approved request back approved, under its id, with its shift and its stamps", async () => {
    const row = approved();
    await del("r1");
    const res = await restore("r1");
    expect(res.status).toBe(201);
    expect(db.requests).toHaveLength(1);
    expect(db.requests[0]).toMatchObject({ id: "r1", status: "approved", autoApproved: true, approvedAt: STAMP, approvedBy: "u7", receivedAt: row.receivedAt, createdAt: row.createdAt, notes: "please", source: "staff", strength: "soft" });
    expect(grid()).toEqual([`s1 ${FEB} orc`]);
    expect(db.deleted).toEqual([]);
  });
  it("brings it back pending with the reason when the schedule can't honor it", async () => {
    approved();
    await del("r1");
    ctl.outcome = { ok: false, reason: "the day is full" };
    expect(await (await restore("r1")).json()).toMatchObject({ status: "pending", flagged: true, flaggedReason: "the day is full" });
    expect(db.requests[0]).toMatchObject({ status: "pending", approvedAt: null, flaggedReason: "the day is full" });
    expect(db.deleted).toEqual([]);
  });
  it("ignores fields the client sends along", async () => {
    db.seedRequest({ id: "r1", staffId: "s1", startDate: FEB, endDate: FEB, kind: "OFF" });
    await del("r1");
    const res = await put("r1", { fromDeleted: db.deleted[0].deletionId, staffId: "s2", startDate: "2027-02-20", endDate: "2027-02-20", kind: "OFF", status: "approved" });
    expect(res.status).toBe(201);
    expect(db.requests[0]).toMatchObject({ staffId: "s1", startDate: at(FEB), status: "pending" });
  });
  it("a second Restore is refused and writes nothing", async () => {
    approved();
    await del("r1");
    const { deletionId } = db.deleted[0];
    await restore("r1", deletionId);
    const before = [db.requests.map((r) => ({ ...r })), db.rows.map((r) => ({ ...r }))];
    expect((await restore("r1", deletionId)).status).toBe(409);
    expect([db.requests, db.rows]).toEqual(before);
  });
  it("an older deletion's Restore does not use up a newer one", async () => {
    approved();
    await del("r1");
    const first = db.deleted[0].deletionId;
    await restore("r1", first);
    await del("r1");
    const newer = structuredClone(db.deleted);
    expect(newer[0].deletionId).not.toBe(first);
    const res = await restore("r1", first);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "This request has changed since. Reload to see the current list." });
    expect(db.requests).toEqual([]);
    expect(db.deleted).toEqual(newer);
  });
  it("is refused when a shift it asked for is gone, or when all its days are in a finished month", async () => {
    approved();
    approved({ id: "r2", startDate: "2027-01-30", endDate: "2027-01-31" });
    db.seedRequest({ id: "r3", staffId: "s1", startDate: FEB, endDate: FEB, kind: "LEAVE", leaveShiftTypeId: null });
    for (const id of ["r1", "r2", "r3"]) await del(id);
    expect((await restore("r2")).status).toBe(409);
    expect((await restore("r3")).status).toBe(409);
    db.shifts = db.shifts.filter((s) => s.id !== "orc");
    expect((await restore("r1")).status).toBe(409);
    expect(db.requests).toEqual([]);
    expect(db.rows).toEqual([]);
    expect(db.deleted.map((d) => d.id)).toEqual(["r1", "r2", "r3"]);
  });
  it("needs schedule:edit", async () => {
    approved();
    await del("r1");
    ctl.permissions = ["requests:view"];
    expect((await restore("r1")).status).toBe(403);
    expect(db.requests).toEqual([]);
  });
  it("Undo on the schedule (the old body) also removes the record", async () => {
    approved();
    await del("r1");
    const res = await put("r1", { staffId: "s1", startDate: FEB, endDate: FEB, kind: "REQUEST_SHIFT", shiftTypeIds: ["orc"], strength: "soft", source: "staff", status: "approved", autoApproved: true });
    expect(res.status).toBe(201);
    expect(db.requests.map((r) => [r.id, r.status])).toEqual([["r1", "approved"]]);
    expect(db.deleted).toEqual([]);
  });
});

describe("Restore never changes a finished month (today is Feb 2, no wait)", () => {
  const REASON = "Restored as pending: approving it would change a finished month.";
  const cases: [string, { startDate: string; endDate: string }, ApprovalDecision][] = [
    ["its own days reach into January", { startDate: "2027-01-31", endDate: "2027-02-01" }, placed(["s1", "2027-01-31", "orc"], ["s1", "2027-02-01", "orc"])],
    ["approving it moves another person in January", { startDate: "2027-02-03", endDate: "2027-02-03" }, placed(["s1", "2027-02-03", "orc"], ["s2", "2027-01-31", "or"])],
  ];
  it.each(cases)("%s: back as pending with the reason, no cell written", async (_name, days, outcome) => {
    approved(days);
    await del("r1");
    db.seed([{ staffId: "s2", date: "2027-01-31", shiftTypeId: "orc" }, { staffId: "s1", date: "2027-02-01", shiftTypeId: "or" }]);
    const before = grid();
    ctl.outcome = outcome;
    const res = await restore("r1");
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ status: "pending", flagged: true, flaggedReason: REASON });
    expect(db.requests).toHaveLength(1);
    expect(db.requests[0]).toMatchObject({ id: "r1", status: "pending", approvedAt: null, flaggedReason: REASON });
    expect(grid()).toEqual(before);
    expect(db.deleted).toEqual([]);
  });
});
