import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { MERGE_SETTINGS_DEFAULTS } from "@/lib/merge-settings";

// Card #1030 S4: the timeline route reads under "who may merge", checks its two parameters before any
// read, and answers 404 for a file YoSched no longer knows.

const h = vi.hoisted(() => ({ signedIn: true, perms: ["schedule:edit"] as string[], loaded: [] as unknown[], file: true as boolean }));
vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => (h.signedIn
    ? { error: null, session: { user: { id: "u1" } }, userId: "u1", permissions: h.perms, staffId: null }
    : { error: new Response(JSON.stringify({ error: "Sign in" }), { status: 401 }) }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    mergeSettings: { findUnique: async () => ({ ...MERGE_SETTINGS_DEFAULTS, historyDays: 200, fileDays: 20, id: "default", updatedAt: new Date(1) }) },
    mergeFile: { findMany: async () => [{ id: "mf", name: "Shared" }] },
    $transaction: async (fn: (tx: unknown) => unknown) => fn({}),
  },
}));
vi.mock("@/lib/merge-timeline", async (orig) => ({
  ...(await orig<typeof import("@/lib/merge-timeline")>()),
  loadTimeline: async (_tx: unknown, fileId: string, month: string) => {
    h.loaded.push([fileId, month]);
    return h.file ? { fileName: "Shared", month, events: [], truncated: { imports: false, runs: false, exports: false, cells: false } } : null;
  },
  timelineFiles: async () => [{ id: "mf", name: "Shared" }],
}));

import { GET } from "../timeline/route";

const get = (qs: string) => GET(new NextRequest(`http://localhost/api/schedule/merge/timeline${qs}`));
beforeEach(() => { h.signedIn = true; h.perms = ["schedule:edit"]; h.loaded = []; h.file = true; });

describe("GET /api/schedule/merge/timeline", () => {
  it("401 signed out and 403 without merge permission, before any read", async () => {
    h.signedIn = false;
    expect((await get("?fileId=mf&month=2027-01")).status).toBe(401);
    h.signedIn = true;
    h.perms = ["schedule:view"];
    expect((await get("?fileId=mf&month=2027-01")).status).toBe(403);
    expect((await get("?files=1")).status).toBe(403);
    expect(h.loaded).toEqual([]);
  });
  it("400 for a missing or overlong file id and for any month but YYYY-MM", async () => {
    for (const qs of ["?month=2027-01", "?fileId=&month=2027-01", `?fileId=${"x".repeat(65)}&month=2027-01`,
      "?fileId=mf", "?fileId=mf&month=2027-13", "?fileId=mf&month=2027-00", "?fileId=mf&month=27-01", "?fileId=mf&month=2027-1", "?fileId=mf&month=2027-01-05"]) {
      expect((await get(qs)).status, qs).toBe(400);
    }
    expect(h.loaded).toEqual([]);
  });
  it("404 for a file no longer known", async () => {
    h.file = false;
    const r = await get("?fileId=gone&month=2027-01");
    expect(r.status).toBe(404);
    expect((await r.json()).error).toMatch(/no longer known/);
  });
  it("the month's timeline with how long the history is kept; ?files=1 lists ids and names only", async () => {
    const r = await get("?fileId=mf&month=2027-01");
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ fileName: "Shared", month: "2027-01", events: [], kept: { historyDays: 200, fileDays: 20 } });
    expect(h.loaded).toEqual([["mf", "2027-01"]]);
    expect(await (await get("?files=1")).json()).toEqual({ files: [{ id: "mf", name: "Shared" }] });
  });
});
