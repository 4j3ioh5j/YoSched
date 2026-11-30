import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { MERGE_SETTINGS_DEFAULTS } from "@/lib/merge-settings";

// Card #611 slice 5: the merge history and its Undo need "who may merge"; Undo syncs request
// approvals after the commit and returns only what this user may see.

const h = vi.hoisted(() => ({ perms: ["schedule:edit"] as string[], undo: null as unknown, synced: [] as unknown[], where: null as unknown }));
vi.mock("@/lib/auth-guard", () => ({ getSession: async () => ({ error: null, session: { user: { id: "u1" } }, userId: "u1", permissions: h.perms, staffId: "s9" }) }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    mergeSettings: { findUnique: async () => ({ ...MERGE_SETTINGS_DEFAULTS, id: "default", updatedAt: new Date(1) }) },
    mergeRun: { findMany: async (a: { where: unknown }) => { h.where = a.where; return [{ id: "run1", fileLabel: "F", userName: "The owner", fileName: "MD.xlsx", rangeStart: new Date("2026-12-01T00:00:00Z"), rangeEnd: new Date("2026-12-31T00:00:00Z"), direction: "into-yosched", counts: {}, undoState: "none", undoneAt: null, createdAt: new Date(5) }]; } },
  },
}));
vi.mock("@/lib/merge-undo", () => ({ undoMerge: async () => h.undo }));
vi.mock("@/lib/request-sync", () => ({
  syncRequestApprovalsAfterCommit: async (...a: unknown[]) => { h.synced.push(a); return [{ id: "r1", staffId: "s9", status: "pending", autoApproved: false }]; },
  visibleRequestChanges: (c: { id: string; status: string; autoApproved: boolean }[]) => c.map(({ id, status, autoApproved }) => ({ id, status, autoApproved })),
}));

import { GET } from "../runs/route";
import { POST } from "../runs/[id]/undo/route";

const ctx = { params: Promise.resolve({ id: "run1" }) };
beforeEach(() => { h.perms = ["schedule:edit"]; h.synced = []; h.undo = { ok: true, state: "full", restored: [{ staffId: "a", date: "2026-12-05" }], leftAlone: [] }; });

describe("merge history and Undo routes", () => {
  it("lists the runs kept by the history setting", async () => {
    const r = await GET();
    expect(r.status).toBe(200);
    expect((await r.json()).runs[0]).toMatchObject({ id: "run1", rangeStart: "2026-12-01", rangeEnd: "2026-12-31" });
    expect(h.where).toMatchObject({ createdAt: { gte: expect.any(Date) } });
  });
  it("someone who may not merge gets 403 on both", async () => {
    h.perms = ["schedule:view"];
    expect((await GET()).status).toBe(403);
    expect((await POST({} as NextRequest, ctx)).status).toBe(403);
  });
  it("Undo syncs request approvals for the cells it put back", async () => {
    const r = await POST({} as NextRequest, ctx);
    expect(await r.json()).toMatchObject({ state: "full", restored: 1, requestChanges: [{ id: "r1" }] });
    expect(h.synced).toEqual([["merge-undo", [{ staffId: "a", date: "2026-12-05" }], "u1"]]);
  });
  it("an Undo refused comes back as is, with no sync", async () => {
    h.undo = { ok: false, status: 409, error: "That merge was already undone." };
    expect((await POST({} as NextRequest, ctx)).status).toBe(409);
    expect(h.synced).toEqual([]);
  });
});

// Card #611 slice 6b-2b: confirming one download needs "who may merge".
vi.mock("@/lib/merge-confirm", () => ({ confirmExport: async (id: string) => (id === "done" ? { ok: false, status: 409, error: "already" } : { ok: true, runId: "r9", agreed: 2, skipped: [] }) }));
import { POST as CONFIRM } from "../exports/[id]/confirm/route";
describe("POST /api/schedule/merge/exports/[id]/confirm", () => {
  it("confirms, or passes a refusal through; 403 without permission", async () => {
    expect(await (await CONFIRM({} as NextRequest, { params: Promise.resolve({ id: "e1" }) })).json()).toMatchObject({ runId: "r9", agreed: 2 });
    expect((await CONFIRM({} as NextRequest, { params: Promise.resolve({ id: "done" }) })).status).toBe(409);
    h.perms = ["schedule:view"];
    expect((await CONFIRM({} as NextRequest, { params: Promise.resolve({ id: "e1" }) })).status).toBe(403);
  });
});
