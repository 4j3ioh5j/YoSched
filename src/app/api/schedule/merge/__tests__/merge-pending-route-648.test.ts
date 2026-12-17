import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { MERGE_SETTINGS_DEFAULTS } from "@/lib/merge-settings";

// Card #648 slice 2: GET /api/schedule/merge/pending needs "who may merge", takes a bounded range,
// and reads in one snapshot (the cells and their live values agree with each other).

const h = vi.hoisted(() => ({ perms: ["schedule:edit"] as string[], iso: null as unknown, ranges: [] as unknown[], pick: "yosched" as string, over: {} as Record<string, string> }));
vi.mock("@/lib/auth-guard", () => ({ getSession: async () => ({ error: null, session: { user: { id: "u1" } }, userId: "u1", permissions: h.perms, staffId: null }) }));
vi.mock("@/lib/prisma", () => {
  const db = {
    mergeSettings: { findUnique: async () => ({ ...MERGE_SETTINGS_DEFAULTS, pickYoschedOnly: h.pick, ...h.over, id: "default", updatedAt: new Date(1) }) },
    $transaction: async (fn: (tx: unknown) => unknown, opts: { isolationLevel?: string }) => { h.iso = opts?.isolationLevel; return fn(db); },
  };
  return { prisma: db };
});
vi.mock("@/lib/merge-pending", async (orig) => ({
  ...(await orig<typeof import("@/lib/merge-pending")>()),
  loadPending: async (_tx: unknown, range: unknown) => { h.ranges.push(range); return { imports: [], cells: [], notes: [], truncated: false }; },
}));

import { GET } from "../pending/route";

const req = (q: string) => new NextRequest(`http://localhost/api/schedule/merge/pending${q}`);
beforeEach(() => { h.perms = ["schedule:edit"]; h.iso = null; h.ranges = []; h.pick = "yosched"; h.over = {}; });

describe("GET /api/schedule/merge/pending", () => {
  it("returns the pending changes of the range, read in one snapshot", async () => {
    const r = await GET(req("?start=2026-12-01&end=2026-12-31"));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ imports: [], cells: [], notes: [], truncated: false, askYoschedOnly: true, asks: { yoschedOnly: true, fileOnly: false, conflict: true, firstSync: true } });
    expect(h.ranges).toEqual([{ start: "2026-12-01", end: "2026-12-31" }]);
    expect(h.iso).toBe("RepeatableRead");
  });
  it("card #1015: says whether approving a change only YoSched made needs a choice (only Take the file's does not)", async () => {
    for (const [pick, ask] of [["yosched", true], ["ask", true], ["file", false]] as const) {
      h.pick = pick;
      expect((await (await GET(req("?start=2026-12-01&end=2026-12-31"))).json()).askYoschedOnly).toBe(ask);
    }
  });
  it("card #1019: says which kinds of change ask before Approve takes the file's value (every pick but Take the file's), and keeps askYoschedOnly for cached pages", async () => {
    h.over = { pickYoschedOnly: "file", pickFileOnly: "ask", pickConflict: "file", pickFirstSync: "yosched" };
    const b = await (await GET(req("?start=2026-12-01&end=2026-12-31"))).json();
    expect(b.asks).toEqual({ yoschedOnly: false, fileOnly: true, conflict: false, firstSync: true });
    expect(b.askYoschedOnly).toBe(false);
  });
  it("someone who may not merge gets 403 and nothing is read", async () => {
    h.perms = ["schedule:view"];
    expect((await GET(req("?start=2026-12-01&end=2026-12-31"))).status).toBe(403);
    expect(h.ranges).toEqual([]);
  });
  it("a missing, malformed or too long range is refused", async () => {
    for (const q of ["", "?start=2026-12-01", "?start=x&end=2026-12-31", "?start=2026-12-31&end=2026-12-01", "?start=2026-01-01&end=2026-12-31"]) {
      expect((await GET(req(q))).status).toBe(400);
    }
    expect(h.ranges).toEqual([]);
  });
});
