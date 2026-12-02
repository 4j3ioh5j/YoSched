import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { MERGE_SETTINGS_DEFAULTS } from "@/lib/merge-settings";

// Card #648 slice 3: POST /api/schedule/merge/pending/decide needs "who may merge", reads a bounded
// JSON body strictly, passes what the page showed to decidePending, returns a refusal's details
// (stale cells, decided ids, competitors, unseen warnings), and syncs request approvals after a commit.

const h = vi.hoisted(() => ({ perms: ["schedule:edit"] as string[], calls: [] as unknown[], result: null as unknown, synced: [] as unknown[] }));
vi.mock("@/lib/auth-guard", () => ({ getSession: async () => ({ error: null, session: { user: { id: "u1", name: "The owner" } }, userId: "u1", permissions: h.perms, staffId: null }) }));
vi.mock("@/lib/prisma", () => ({ prisma: { mergeSettings: { findUnique: async () => ({ ...MERGE_SETTINGS_DEFAULTS, id: "default", updatedAt: new Date(1) }) } } }));
vi.mock("@/lib/merge-decide", async (orig) => ({
  ...(await orig<typeof import("@/lib/merge-decide")>()),
  decidePending: async (a: unknown) => { h.calls.push(a); return h.result; },
}));
vi.mock("@/lib/request-sync", () => ({
  syncRequestApprovalsAfterCommit: async (_w: string, cells: unknown) => { h.synced.push(cells); return []; },
  visibleRequestChanges: () => [],
}));

import { POST } from "../pending/decide/route";

const V = "2026-11-30T10:00:00.000Z";
const body = (over: Record<string, unknown> = {}) => ({ importId: "imp1", decisions: [{ cellId: "c1", revision: "r1", action: "approve", version: V }], seenWarnings: [], applyKey: "k-1", ...over });
const post = (b: unknown) => POST(new NextRequest("http://localhost/api/schedule/merge/pending/decide", { method: "POST", body: typeof b === "string" ? b : JSON.stringify(b) }));
beforeEach(() => {
  h.perms = ["schedule:edit"]; h.calls = []; h.synced = [];
  h.result = { ok: true, replay: false, runId: "run1", cells: [{ staffId: "a", date: "2026-12-05" }], approved: 1, rejected: 0, alreadyMatched: 0, closed: false };
});

describe("POST /api/schedule/merge/pending/decide", () => {
  it("decides, then syncs request approvals for the cells written", async () => {
    const r = await post(body({ choiceAck: true, competitors: [{ importId: "imp2", cellId: "x1", proposalKey: "shift:d", revision: "r9" }], decisions: [{ cellId: "c1", revision: "r1", action: { option: 1 }, version: null }] }));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ replay: false, runId: "run1", cells: 1, approved: 1 });
    expect(h.calls[0]).toMatchObject({ importId: "imp1", applyKey: "k-1", choiceAck: true, user: { id: "u1", name: "The owner" }, decisions: [{ cellId: "c1", action: { option: 1 }, version: null }], competitors: [{ cellId: "x1" }] });
    expect(h.synced).toEqual([[{ staffId: "a", date: "2026-12-05" }]]);
  });

  it("without permission → 403, nothing decided", async () => {
    h.perms = [];
    expect((await post(body())).status).toBe(403);
    expect(h.calls).toEqual([]);
  });

  it("a malformed body → 400, nothing decided", async () => {
    for (const b of [
      "not json",
      body({ importId: "" }),
      body({ decisions: [] }),
      body({ decisions: [{ cellId: "c1", revision: "r1", action: "take", version: V }] }),
      body({ decisions: [{ cellId: "c1", revision: "r1", action: "approve", version: "yesterday" }] }),
      body({ decisions: [{ cellId: "c1", revision: "r1", action: { option: -1 }, version: V }] }),
      body({ competitors: [{ importId: "imp2" }] }),
      body({ competitors: "all" }),
      body({ applyKey: "bad key!" }),
      body({ seenWarnings: [1] }),
    ]) expect((await post(b)).status).toBe(400);
    expect(h.calls).toEqual([]);
  });

  it("a refusal returns its status and details; a replay syncs nothing", async () => {
    h.result = { ok: false, status: 409, error: "Someone changed the schedule", staleCells: [{ cellId: "c1", now: "x", version: V }] };
    const r = await post(body());
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "Someone changed the schedule", staleCells: [{ cellId: "c1", now: "x", version: V }] });
    h.result = { ok: true, replay: true, runId: "run1", cells: [{ staffId: "a", date: "2026-12-05" }] };
    expect(await (await post(body())).json()).toEqual({ replay: true, runId: "run1", requestChanges: [] });
    expect(h.synced).toEqual([]);
  });
});
