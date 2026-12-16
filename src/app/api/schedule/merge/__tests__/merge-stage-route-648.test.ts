import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { MERGE_SETTINGS_DEFAULTS } from "@/lib/merge-settings";

// Card #648 (review #3833): "Show on the schedule" answers with the name the server keeps for the
// file, so a replay of a file made under an earlier name is never listed under the box's new text.

const h = vi.hoisted(() => ({ result: null as unknown, calls: [] as Record<string, unknown>[] }));
vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => ({ error: null, session: { user: { id: "u1", name: "The owner" } }, userId: "u1", permissions: ["schedule:edit"], staffId: null }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    mergeSettings: { findUnique: async () => ({ ...MERGE_SETTINGS_DEFAULTS, id: "default", updatedAt: new Date(1) }) },
    user: { findUnique: async () => ({ name: "The owner", email: null }) },
    mergeFile: { findUnique: async (q: { where: { id: string } }) => (q.where.id === "fA" ? { name: "A file" } : null) },
  },
}));
vi.mock("@/lib/merge-stage", () => ({ stageMerge: async (a: Record<string, unknown>) => { h.calls.push(a); return h.result; } }));

import { POST } from "../stage/route";

function upload(fields: Record<string, string>): NextRequest {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  form.set("file", new Blob([new Uint8Array(10)]), "MD.xlsx");
  const r = new Request("http://x", { method: "POST", body: form });
  return { headers: new Headers(r.headers), body: r.body } as unknown as NextRequest;
}
const ok = { rangeStart: "2026-12-01", rangeEnd: "2026-12-31", fileId: "", stageKey: "k-1", newFileName: "B file" };
beforeEach(() => { h.calls = []; });

describe("POST /api/schedule/merge/stage", () => {
  it("names the file the changes were stored for, as the server keeps it", async () => {
    h.result = { ok: true, replay: true, importId: "i1", fileId: "fA", pending: 2, notes: 0, rejectedEarlier: 0, first: { date: "2026-12-07", staffId: "s1" } };
    const r = await POST(upload(ok));
    expect(r.status).toBe(200);
    // Card #993 P3a: the first change passes through, for the grid to go to.
    expect(await r.json()).toMatchObject({ replay: true, fileId: "fA", fileLabel: "A file", pending: 2, first: { date: "2026-12-07", staffId: "s1" } });
  });
  it("a refusal passes through without a name lookup", async () => {
    h.result = { ok: false, status: 409, error: "Review again." };
    const r = await POST(upload(ok));
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "Review again." });
  });
});
