import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { MERGE_SETTINGS_DEFAULTS } from "@/lib/merge-settings";

// Card #842: POST /api/schedule/merge/export/preview. "Who may merge" before the upload is read;
// the reply is the preview; nothing is written or recorded.

const h = vi.hoisted(() => ({ perms: ["schedule:edit"] as string[], bodyRead: false, calls: 0, writes: 0, args: null as unknown, result: null as unknown }));
vi.mock("@/lib/auth-guard", () => ({ getSession: async () => ({ error: null, session: { user: { id: "u1" } }, userId: "u1", permissions: h.perms, staffId: null }) }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    mergeSettings: { findUnique: async () => ({ ...MERGE_SETTINGS_DEFAULTS, id: "default", updatedAt: new Date(1) }) },
    $transaction: async () => { h.writes++; throw new Error("no write expected"); },
  },
}));
vi.mock("@/lib/merge-export-run", async (orig) => ({
  ...(await orig<typeof import("@/lib/merge-export-run")>()),
  previewExport: async (a: unknown) => { h.calls++; h.args = a; return h.result; },
}));

import { POST } from "../export/preview/route";

function upload(extra: Record<string, string> = {}): NextRequest {
  const form = new FormData();
  for (const [k, v] of Object.entries(extra)) form.set(k, v);
  form.set("rangeStart", "2026-12-01"); form.set("rangeEnd", "2026-12-31"); form.set("fileId", "f1");
  form.set("file", new Blob([new Uint8Array(10)]), "MD.xlsx");
  const r = new Request("http://x", { method: "POST", body: form });
  const reader = r.body!.getReader();
  const body = new ReadableStream<Uint8Array>({ async pull(c) { h.bodyRead = true; const { done, value } = await reader.read(); if (done) c.close(); else c.enqueue(value); } }, { highWaterMark: 0 });
  return { headers: new Headers(r.headers), body } as unknown as NextRequest;
}
const PREVIEW = { layout: "yosched", total: 3, cells: [{ staffId: "a", date: "2026-12-05", value: "OR" }], cellCount: 1, other: [], otherCount: 0, removed: [], removedCount: 0, truncated: false };
beforeEach(() => { h.perms = ["schedule:edit"]; h.bodyRead = false; h.calls = 0; h.writes = 0; h.args = null; h.result = { ok: true, preview: PREVIEW }; });

describe("POST /api/schedule/merge/export/preview", () => {
  it("returns the preview, not cached, and writes nothing", async () => {
    const r = await POST(upload({ codes: JSON.stringify({ " preop ": "pre" }) }));
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(await r.json()).toEqual({ preview: PREVIEW });
    expect(h.writes).toBe(0);
    // The download's own choices reach the preview (the same cells are written).
    expect(h.args).toMatchObject({ fileName: "MD.xlsx", fileId: "f1", range: { start: "2026-12-01", end: "2026-12-31" }, codes: { PREOP: "pre" } });
  });
  it("someone who may not merge gets 403 and the upload is never read", async () => {
    h.perms = ["schedule:view"];
    expect((await POST(upload())).status).toBe(403);
    expect(h.bodyRead).toBe(false);
    expect(h.calls).toBe(0);
  });
  it("a download that would be refused is refused here with the same words", async () => {
    h.result = { ok: false, status: 400, error: "The merged file would be too large to download." };
    const r = await POST(upload());
    expect(r.status).toBe(400);
    expect((await r.json()).error).toBe("The merged file would be too large to download.");
  });
});
