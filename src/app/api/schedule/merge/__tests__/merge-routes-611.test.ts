import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { MERGE_SETTINGS_DEFAULTS } from "@/lib/merge-settings";

// Card #611 slice 4: the merge review routes. Login and the "who may merge" check come before the
// upload is read; the upload and every field are capped; nothing is ever written.

const h = vi.hoisted(() => ({
  perms: ["schedule:edit"] as string[],
  settings: {} as Record<string, unknown>,
  writes: [] as string[],
  bodyRead: false,
  runs: [] as unknown[],
  periodsCalled: false,
}));

vi.mock("@/lib/auth-guard", () => ({
  getSession: async (p?: string) =>
    p === undefined || h.perms.includes(p)
      ? { error: null, session: { user: { id: "u" } }, userId: "u", permissions: h.perms, staffId: null }
      : { error: new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }) },
}));
vi.mock("@/lib/prisma", () => {
  const write = (name: string) => async () => { h.writes.push(name); return {}; };
  const reads = {
    findUnique: async () => ({ ...h.settings, id: "default", updatedAt: new Date(1) }),
    findFirst: async () => ({ timeZone: "UTC" }),
    findMany: async () => [{ id: "f1", name: "Shared MD schedule", layoutId: null }],
    create: write("create"), update: write("update"), upsert: write("upsert"), delete: write("delete"),
    createMany: write("createMany"), updateMany: write("updateMany"), deleteMany: write("deleteMany"),
  };
  return { prisma: new Proxy({}, { get: () => reads }) };
});
vi.mock("@/lib/pay-periods-server", () => ({
  getPayPeriods: async () => { h.periodsCalled = true; return [{ id: "p", startDate: new Date("2026-12-06T00:00:00Z"), endDate: new Date("2026-12-19T00:00:00Z"), targetHours: 80 }]; },
}));
vi.mock("@/lib/merge-review-run", () => ({
  runReview: async (a: unknown) => { h.runs.push(a); return { ok: true, review: { rows: [] } }; },
}));

import { GET as startGET } from "../start/route";
import { POST as reviewPOST } from "../review/route";
import { FORM_FIELDS_MAX } from "@/lib/merge-form";

const MB = 1024 * 1024;
function upload(fields: Record<string, string>, file?: { name: string; bytes: number }, headers: Record<string, string> = {}): NextRequest {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  if (file) form.set("file", new Blob([new Uint8Array(file.bytes)]), file.name);
  const r = new Request("http://x/api/schedule/merge/review", { method: "POST", body: form });
  const reader = r.body!.getReader();
  // Marks the upload as read only when someone pulls from it.
  const tracked = new ReadableStream<Uint8Array>({
    async pull(c) { h.bodyRead = true; const { done, value } = await reader.read(); if (done) c.close(); else c.enqueue(value); },
  }, { highWaterMark: 0 });
  const hs = new Headers(r.headers);
  for (const [k, v] of Object.entries(headers)) hs.set(k, v);
  return { headers: hs, body: tracked } as unknown as NextRequest;
}
const ok = { rangeStart: "2026-12-01", rangeEnd: "2026-12-31", fileId: "" };

beforeEach(() => {
  h.perms = ["schedule:edit"];
  h.settings = { ...MERGE_SETTINGS_DEFAULTS };
  h.writes = [];
  h.bodyRead = false;
  h.runs = [];
  h.periodsCalled = false;
});

describe("GET /api/schedule/merge/start", () => {
  it("gives the default range, today and the files", async () => {
    const r = await startGET();
    expect(r.status).toBe(200);
    const b = await r.json();
    expect(b.files).toEqual([{ id: "f1", name: "Shared MD schedule", layoutId: null }]);
    expect(b.range).toMatchObject({ start: expect.any(String), end: expect.any(String) });
  });
  it("someone who may not merge gets 403, before any pay period is read", async () => {
    h.perms = ["schedule:view"];
    expect((await startGET()).status).toBe(403);
    h.perms = ["schedule:edit"];
    h.settings = { ...MERGE_SETTINGS_DEFAULTS, extraPermission: "schedule:auto" };
    expect((await startGET()).status).toBe(403);
    expect(h.periodsCalled).toBe(false);
  });
});

describe("POST /api/schedule/merge/review", () => {
  it("runs the review with the file and the range; writes nothing", async () => {
    const r = await reviewPOST(upload(ok, { name: "MD.xlsx", bytes: 100 }));
    expect(r.status).toBe(200);
    expect(h.runs).toHaveLength(1);
    expect(h.runs[0]).toMatchObject({ fileName: "MD.xlsx", range: { start: "2026-12-01", end: "2026-12-31" }, fileId: null });
    expect(h.writes).toEqual([]);
  });
  it("someone who may not merge gets 403 and the upload is never read", async () => {
    h.perms = ["schedule:view", "settings:edit"];
    expect((await reviewPOST(upload(ok, { name: "MD.xlsx", bytes: 100 }))).status).toBe(403);
    h.perms = ["schedule:edit"];
    h.settings = { ...MERGE_SETTINGS_DEFAULTS, extraPermission: "data:backup" };
    expect((await reviewPOST(upload(ok, { name: "MD.xlsx", bytes: 100 }))).status).toBe(403);
    expect(h.bodyRead).toBe(false);
    expect(h.runs).toHaveLength(0);
  });
  // The cap is the file setting plus a fixed allowance for the form's other fields.
  it("a declared size over the cap is refused (413) before the upload is read", async () => {
    h.settings = { ...MERGE_SETTINGS_DEFAULTS, maxUploadMb: 1 };
    const r = await reviewPOST(upload(ok, { name: "MD.xlsx", bytes: 10 }, { "content-length": String(1 * MB + FORM_FIELDS_MAX + 1) }));
    expect(r.status).toBe(413);
    expect(h.bodyRead).toBe(false);
  });
  it("an upload larger than the cap is refused (413) while it streams", async () => {
    h.settings = { ...MERGE_SETTINGS_DEFAULTS, maxUploadMb: 1 };
    const r = await reviewPOST(upload(ok, { name: "MD.xlsx", bytes: 2 * MB }));
    expect(r.status).toBe(413);
    expect(h.runs).toHaveLength(0);
  });
  it.each([
    ["no file", ok, undefined],
    ["a bad date", { ...ok, rangeStart: "2026-13-01" }, { name: "MD.xlsx", bytes: 10 }],
    ["an end before the start", { ...ok, rangeEnd: "2026-11-01" }, { name: "MD.xlsx", bytes: 10 }],
    ["a range over 366 days", { ...ok, rangeEnd: "2028-01-01" }, { name: "MD.xlsx", bytes: 10 }],
    ["a mapping that is not JSON", { ...ok, columns: "{" }, { name: "MD.xlsx", bytes: 10 }],
    ["a mapping too large", { ...ok, columns: JSON.stringify({ x: "y".repeat(70_000) }) }, { name: "MD.xlsx", bytes: 10 }],
    ["picks that are not a list of picks", { ...ok, picks: JSON.stringify({ "a|2026-12-01": "maybe" }) }, { name: "MD.xlsx", bytes: 10 }],
    ["a date column that is not a whole number", { ...ok, dateCols: JSON.stringify({ JAN: -1 }) }, { name: "MD.xlsx", bytes: 10 }],
  ])("refuses %s (400)", async (_w, fields, file) => {
    const r = await reviewPOST(upload(fields as Record<string, string>, file as { name: string; bytes: number } | undefined));
    expect(r.status).toBe(400);
    expect(h.runs).toHaveLength(0);
  });
  it("passes a mapping, date columns and picks through, checked", async () => {
    const r = await reviewPOST(upload({
      ...ok, fileId: "f1",
      columns: JSON.stringify({ "DR A": { kind: "staff", staffId: "s1" } }),
      dateCols: JSON.stringify({ "JAN 2026": 2 }),
      picks: JSON.stringify({ "s1|2026-12-01": "file", "s1|2026-12-02": { option: 1 } }),
    }, { name: "MD.xlsx", bytes: 10 }));
    expect(r.status).toBe(200);
    expect(h.runs[0]).toMatchObject({
      fileId: "f1",
      columns: { "DR A": { kind: "staff", staffId: "s1" } },
      dateCols: { "JAN 2026": 2 },
      picks: { "s1|2026-12-01": "file", "s1|2026-12-02": { option: 1 } },
    });
  });
});
