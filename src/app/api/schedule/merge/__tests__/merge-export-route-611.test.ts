import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { MERGE_SETTINGS_DEFAULTS } from "@/lib/merge-settings";

// Card #611 slice 6b-1: POST /api/schedule/merge/export. "Who may merge" before the upload is
// read; the reply is the file with its name; nothing is written.

const h = vi.hoisted(() => ({ bytes: new Uint8Array([1, 2]) as Uint8Array, perms: ["schedule:edit"] as string[], bodyRead: false, calls: 0, writes: 0, sent: null as unknown, exports: [] as unknown[], cells: [] as unknown[], failFk: false, pruned: [] as unknown[], args: null as unknown }));
vi.mock("@/lib/auth-guard", () => ({ getSession: async () => ({ error: null, session: { user: { id: "u1" } }, userId: "u1", permissions: h.perms, staffId: null }) }));
vi.mock("@/lib/prisma", () => {
  const tx = {
    mergeExport: {
      create: async (a: { data: { id?: string } }) => { if (h.failFk) throw Object.assign(new Error("fk"), { code: "P2003" }); h.exports.push(a.data); return { id: a.data.id ?? "e1" }; },
      deleteMany: async (a: { where: unknown }) => { h.pruned.push(a.where); return { count: 0 }; },
    },
    mergeExportCell: { createMany: async (a: { data: unknown[] }) => { h.cells.push(...a.data); return { count: a.data.length }; } },
  };
  return { prisma: { mergeSettings: { findUnique: async () => ({ ...MERGE_SETTINGS_DEFAULTS, id: "default", updatedAt: new Date(1) }) }, $transaction: async (fn: (t: unknown) => unknown) => fn(tx) } };
});
vi.mock("@/lib/merge-export-run", async (orig) => ({
  ...(await orig<typeof import("@/lib/merge-export-run")>()),
  runExport: async (a: unknown) => { h.calls++; h.args = a; return { ok: true, bytes: h.bytes, name: "MD merged 2026-11-30.xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", sent: h.sent }; },
}));

import { POST } from "../export/route";

function upload(extra: Record<string, string> = {}): NextRequest {
  const form = new FormData();
  for (const [k, v] of Object.entries(extra)) form.set(k, v);
  form.set("rangeStart", "2026-12-01"); form.set("rangeEnd", "2026-12-31"); form.set("fileId", "");
  form.set("file", new Blob([new Uint8Array(10)]), "MD.xlsx");
  const r = new Request("http://x", { method: "POST", body: form });
  const reader = r.body!.getReader();
  const body = new ReadableStream<Uint8Array>({ async pull(c) { h.bodyRead = true; const { done, value } = await reader.read(); if (done) c.close(); else c.enqueue(value); } }, { highWaterMark: 0 });
  return { headers: new Headers(r.headers), body } as unknown as NextRequest;
}
beforeEach(() => { h.bytes = new Uint8Array([1, 2]); h.perms = ["schedule:edit"]; h.bodyRead = false; h.calls = 0; h.sent = null; h.exports = []; h.cells = []; h.failFk = false; h.pruned = []; });

describe("POST /api/schedule/merge/export", () => {
  it("card #629 slice 2: the codes chosen in the review reach the merged file, normalized", async () => {
    expect((await POST(upload({ codes: JSON.stringify({ " preop ": "pre" }) }))).status).toBe(200);
    expect((h.args as { codes?: unknown }).codes).toEqual({ PREOP: "pre" });
    expect((await POST(upload({ codes: "[1]" }))).status).toBe(400);
  });
  it("returns the file with its name, type and no caching", async () => {
    const r = await POST(upload());
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("spreadsheetml");
    expect(r.headers.get("content-disposition")).toContain("filename*=UTF-8''MD%20merged%202026-11-30.xlsx");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
  });
  it("someone who may not merge gets 403 and the upload is never read", async () => {
    h.perms = ["schedule:view"];
    expect((await POST(upload())).status).toBe(403);
    expect(h.bodyRead).toBe(false);
    expect(h.calls).toBe(0);
  });
  it("a named file's download is recorded as one export with the cells it holds (slice 6b-2b)", async () => {
    h.sent = { fileId: "f1", layout: "yosched", cells: [{ staffId: "a", date: "2026-12-05", value: "or", baselineRevision: "r1" }] };
    expect((await POST(upload())).status).toBe(200);
    expect(h.exports).toEqual([expect.objectContaining({ fileId: "f1", layout: "yosched", fileName: "MD merged 2026-11-30.xlsx" })]);
    expect(h.cells).toEqual([expect.objectContaining({ exportId: "e1", staffId: "a", value: "or", baselineRevision: "r1" })]);
    // Review #3659: the reply names the recorded download; older downloads past the kept days go.
    const r2 = await POST(upload());
    expect(r2.headers.get("x-merge-export-id")).toBe("e1");
    expect(r2.headers.get("x-merge-export-cells")).toBe("1");
    expect(h.pruned[0]).toMatchObject({ fileId: "f1", exportedAt: { lt: expect.any(Date) } });
  });
  it("no file identity records nothing; a file forgotten meanwhile still downloads", async () => {
    expect((await POST(upload())).status).toBe(200);
    expect(h.exports).toEqual([]);
    h.sent = { fileId: "gone", layout: "yosched", cells: [] };
    h.failFk = true;
    expect((await POST(upload())).status).toBe(200);
  });
  it("card #1030 S3: the export gets a fresh stamp id and the exporter; a stamped record takes that id", async () => {
    expect((await POST(upload())).status).toBe(200);
    const a = h.args as { stampId?: string; user?: { id: string } };
    expect(a.stampId).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.user).toMatchObject({ id: "u1" });
    h.sent = { fileId: "f1", layout: "original", cells: [], stampId: "st-1" };
    const r = await POST(upload());
    expect(h.exports.at(-1)).toMatchObject({ id: "st-1", confirmMode: "stamp" });
    expect(r.headers.get("x-merge-export-id")).toBe("st-1");
    h.sent = { fileId: "f1", layout: "original", cells: [], stampId: null };
    await POST(upload());
    expect(h.exports.at(-1)).toMatchObject({ confirmMode: "manual" });
    expect(h.exports.at(-1)).not.toHaveProperty("id");
  });
  it("card #1030 S3: a stamped file whose record could not be made leaves without its stamp", async () => {
    const ExcelJS = (await import("exceljs")).default;
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("S").getCell("A1").value = "DATE";
    const { writeStamp, readStamp, stampValue } = await import("@/lib/xlsx-stamp");
    const w = writeStamp(new Uint8Array(await wb.xlsx.writeBuffer()), stampValue("st-2"));
    if (!w.ok) throw new Error(w.error);
    h.bytes = w.bytes;
    h.sent = { fileId: "gone", layout: "original", cells: [], stampId: "st-2" };
    h.failFk = true;
    const r = await POST(upload());
    expect(r.status).toBe(200);
    expect(r.headers.get("x-merge-export-id")).toBeNull();
    expect(readStamp(new Uint8Array(await r.arrayBuffer()))).toBeNull();
  });
});
