import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { MERGE_SETTINGS_DEFAULTS } from "@/lib/merge-settings";

// Card #1030 S2: POST /api/schedule/merge/export takes Export's `layout`; every reply says the layout it wrote
// (X-Export-Layout), recorded or not, so a page never takes YoSched's layout for the original one.

const h = vi.hoisted(() => ({ args: null as null | Record<string, unknown>, layout: "original" as "original" | "yosched", calls: 0 }));
vi.mock("@/lib/auth-guard", () => ({ getSession: async () => ({ error: null, session: { user: { id: "u1" } }, userId: "u1", permissions: ["schedule:edit"], staffId: null }) }));
vi.mock("@/lib/prisma", () => ({ prisma: { mergeSettings: { findUnique: async () => ({ ...MERGE_SETTINGS_DEFAULTS, id: "default", updatedAt: new Date(1) }) }, $transaction: async () => null } }));
vi.mock("@/lib/merge-export-run", async (orig) => ({
  ...(await orig<typeof import("@/lib/merge-export-run")>()),
  runExport: async (a: Record<string, unknown>) => { h.calls++; h.args = a; return { ok: true, bytes: new Uint8Array([1]), name: "MD merged.xlsx", mime: "application/octet-stream", sent: null, layout: h.layout }; },
}));

import { POST } from "../export/route";

function upload(extra: Record<string, string> = {}): NextRequest {
  const form = new FormData();
  for (const [k, v] of Object.entries(extra)) form.set(k, v);
  form.set("rangeStart", "2026-12-01"); form.set("rangeEnd", "2026-12-31"); form.set("fileId", "");
  form.set("file", new Blob([new Uint8Array(10)]), "MD.xlsx");
  return new Request("http://x", { method: "POST", body: form }) as unknown as NextRequest;
}
beforeEach(() => { h.args = null; h.layout = "original"; h.calls = 0; });

describe("POST /api/schedule/merge/export: layout (card #1030 S2)", () => {
  it("passes layout=original and says so on the reply, with nothing recorded", async () => {
    const r = await POST(upload({ layout: "original" }));
    expect(r.status).toBe(200);
    expect(h.args?.layout).toBe("original");
    expect(r.headers.get("X-Export-Layout")).toBe("original");
    expect(r.headers.get("X-Merge-Export-Id")).toBeNull();
  });
  it("passes layout=yosched", async () => {
    h.layout = "yosched";
    const r = await POST(upload({ layout: "yosched" }));
    expect(h.args?.layout).toBe("yosched");
    expect(r.headers.get("X-Export-Layout")).toBe("yosched");
  });
  it("no layout (a page from before S2) passes null: the setting decides", async () => {
    await POST(upload());
    expect(h.args?.layout).toBeNull();
  });
  it("any other layout is refused before the export runs", async () => {
    const r = await POST(upload({ layout: "Original" }));
    expect(r.status).toBe(400);
    expect((await r.json()).error).toBe("Choose the file's layout again.");
    expect(h.calls).toBe(0);
  });
});
