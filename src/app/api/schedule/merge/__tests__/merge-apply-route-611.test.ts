import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { MERGE_SETTINGS_DEFAULTS } from "@/lib/merge-settings";

// Card #611 slice 5: POST /api/schedule/merge/apply. Login and "who may merge" before the upload
// is read; every field bounded; request approvals synced after the commit, and only the changes
// this user may see are returned.

const h = vi.hoisted(() => ({
  perms: ["schedule:edit"] as string[],
  bodyRead: false,
  calls: [] as Record<string, unknown>[],
  result: null as unknown,
  synced: [] as unknown[],
}));

vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => ({ error: null, session: { user: { id: "u1", name: "The owner" } }, userId: "u1", permissions: h.perms, staffId: "s9" }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    mergeSettings: { findUnique: async () => ({ ...MERGE_SETTINGS_DEFAULTS, id: "default", updatedAt: new Date(1) }) },
    user: { findUnique: async () => ({ name: "The owner", email: null }) },
    mergeFile: { findUnique: async (q: { where: { id: string } }) => (q.where.id === "fA" ? { name: "A file" } : null) },
  },
}));
vi.mock("@/lib/merge-apply", () => ({
  applyMerge: async (a: Record<string, unknown>) => { h.calls.push(a); return h.result; },
}));
vi.mock("@/lib/request-sync", () => ({
  syncRequestApprovalsAfterCommit: async (...a: unknown[]) => { h.synced.push(a); return [{ id: "r1", staffId: "s9", status: "approved", autoApproved: true }, { id: "r2", staffId: "other", status: "pending", autoApproved: false }]; },
  visibleRequestChanges: (changes: { id: string; staffId: string; status: string; autoApproved: boolean }[], v: { staffId: string | null }) =>
    changes.filter((c) => c.staffId === v.staffId).map(({ id, status, autoApproved }) => ({ id, status, autoApproved })),
}));

import { POST } from "../apply/route";

function upload(fields: Record<string, string>): NextRequest {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  form.set("file", new Blob([new Uint8Array(10)]), "MD.xlsx");
  const r = new Request("http://x", { method: "POST", body: form });
  const reader = r.body!.getReader();
  const body = new ReadableStream<Uint8Array>({ async pull(c) { h.bodyRead = true; const { done, value } = await reader.read(); if (done) c.close(); else c.enqueue(value); } }, { highWaterMark: 0 });
  return { headers: new Headers(r.headers), body } as unknown as NextRequest;
}
const ok = {
  rangeStart: "2026-12-01", rangeEnd: "2026-12-31", fileId: "",
  picks: JSON.stringify({ "a|2026-12-05": "file" }),
  versions: JSON.stringify({ "a|2026-12-05": null }),
  expect: JSON.stringify({ "a|2026-12-05": "or" }),
  seenWarnings: JSON.stringify(["staffing|2026-12-05|short"]),
  applyKey: "3f6c1e2a-0b1d-4c5e-9f00-123456789abc",
};

beforeEach(() => {
  h.perms = ["schedule:edit"]; h.bodyRead = false; h.calls = []; h.synced = [];
  h.result = { ok: true, replay: false, runId: "run1", cells: [{ staffId: "a", date: "2026-12-05" }] };
});

describe("POST /api/schedule/merge/apply", () => {
  it("applies with every field passed through checked, then syncs requests after the commit", async () => {
    const r = await POST(upload({ ...ok, newFileName: "  Shared MD schedule " }));
    expect(r.status).toBe(200);
    expect(h.calls[0]).toMatchObject({
      picks: { "a|2026-12-05": "file" }, versions: { "a|2026-12-05": null }, expect: { "a|2026-12-05": "or" },
      seenWarnings: ["staffing|2026-12-05|short"], applyKey: ok.applyKey, newFileName: "Shared MD schedule", user: { id: "u1" },
    });
    expect(h.synced).toEqual([["merge", [{ staffId: "a", date: "2026-12-05" }], "u1"]]);
    expect((await r.json()).requestChanges).toEqual([{ id: "r1", status: "approved", autoApproved: true }]);
  });
  it("a replayed apply does not sync again", async () => {
    h.result = { ok: true, replay: true, runId: "run1", cells: [] };
    const r = await POST(upload(ok));
    expect(await r.json()).toMatchObject({ replay: true, runId: "run1" });
    expect(h.synced).toEqual([]);
  });
  // Review #3833: a retry after a lost reply may replay a file made under an earlier name; the page
  // lists the file under the name the server keeps, never the name box's current text.
  it("a reply names the file the merge was recorded for, as the server keeps it", async () => {
    h.result = { ok: true, replay: true, runId: "run1", cells: [], fileId: "fA" };
    expect(await (await POST(upload({ ...ok, newFileName: "B file" }))).json()).toMatchObject({ replay: true, fileId: "fA", fileLabel: "A file" });
    h.result = { ok: true, replay: false, runId: "run2", cells: [], fileId: "fA" };
    expect(await (await POST(upload(ok))).json()).toMatchObject({ fileId: "fA", fileLabel: "A file" });
    h.result = { ok: true, replay: false, runId: "run3", cells: [], fileId: null };
    expect(await (await POST(upload(ok))).json()).toMatchObject({ fileId: null, fileLabel: null });
  });
  it("someone who may not merge gets 403 and the upload is never read", async () => {
    h.perms = ["schedule:view"];
    expect((await POST(upload(ok))).status).toBe(403);
    expect(h.bodyRead).toBe(false);
  });
  it.each([
    ["no picks", { picks: "" }],
    ["no versions", { versions: "" }],
    ["versions that are not times", { versions: JSON.stringify({ "a|2026-12-05": "soon" }) }],
    ["expected values that are not ids", { expect: JSON.stringify({ "a|2026-12-05": 5 }) }],
    ["no apply key", { applyKey: "" }],
    ["an apply key with odd characters", { applyKey: "a b" }],
    ["warnings that are not a list of text", { seenWarnings: JSON.stringify([1]) }],
    ["a file name too long", { newFileName: "x".repeat(200) }],
  ])("refuses %s (400)", async (_w, over) => {
    expect((await POST(upload({ ...ok, ...over } as Record<string, string>))).status).toBe(400);
    expect(h.calls).toHaveLength(0);
  });
  it("a refusal from the merge comes back as is", async () => {
    h.result = { ok: false, status: 409, error: "Someone changed the schedule after the review. Review again.", stale: ["a|2026-12-05"] };
    const r = await POST(upload(ok));
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ stale: ["a|2026-12-05"] });
    expect(h.synced).toEqual([]);
  });
});
