import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHash } from "node:crypto";
import type { NextRequest } from "next/server";
import { MERGE_SETTINGS_DEFAULTS } from "@/lib/merge-settings";

// Card #993 P1: POST /api/schedule/merge/file-months says which months an uploaded file holds.
// The same upload gate as the review (login and "who may merge" before the upload is read, the
// File merge size cap by declared size and while it streams); read only: nothing is written.

const h = vi.hoisted(() => ({
  perms: ["schedule:edit"] as string[],
  settings: {} as Record<string, unknown>,
  writes: [] as string[],
  bodyRead: false,
  // Card #993 P2: rows the identity reads find, by model; and the where clauses they were asked.
  rows: {} as Record<string, { findMany?: unknown[]; findFirst?: unknown; findUnique?: unknown }>,
  asked: {} as Record<string, unknown>,
  // Card #1018 L1: the staff and remembered names the people count reads.
  staff: [] as unknown[],
  aliases: [] as unknown[],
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
    findMany: async () => [],
    create: write("create"), update: write("update"), upsert: write("upsert"), delete: write("delete"),
    createMany: write("createMany"), updateMany: write("updateMany"), deleteMany: write("deleteMany"),
    $executeRaw: write("$executeRaw"), $executeRawUnsafe: write("$executeRawUnsafe"),
  };
  const IDENTITY = new Set(["mergeExport", "mergeRun", "mergeImport", "mergeFile"]);
  return {
    prisma: new Proxy({}, {
      get: (_t, model: string) => (model === "staff" ? { ...reads, findMany: async () => h.staff }
        : model === "mergeStaffAlias" ? { ...reads, findMany: async () => h.aliases }
        : IDENTITY.has(model)
        ? {
          ...reads,
          findMany: async (a: { where: unknown }) => { h.asked[`${model}.findMany`] = a.where; return h.rows[model]?.findMany ?? []; },
          findFirst: async (a: { where: unknown }) => { h.asked[`${model}.findFirst`] = a.where; return h.rows[model]?.findFirst ?? null; },
          findUnique: async (a: { where: unknown }) => { h.asked[`${model}.findUnique`] = a.where; return h.rows[model]?.findUnique ?? null; },
        }
        : reads),
    }),
  };
});

import ExcelJS from "exceljs";
import { POST } from "../file-months/route";
import { writeStamp, stampValue } from "@/lib/xlsx-stamp";
import { FORM_FIELDS_MAX } from "@/lib/merge-form";

const MB = 1024 * 1024;
function upload(file?: { name: string; body: string | Uint8Array<ArrayBuffer> }, headers: Record<string, string> = {}): NextRequest {
  const form = new FormData();
  if (file) form.set("file", new Blob([file.body]), file.name);
  const r = new Request("http://x/api/schedule/merge/file-months", { method: "POST", body: form });
  const reader = r.body!.getReader();
  const tracked = new ReadableStream<Uint8Array>({
    async pull(c) { h.bodyRead = true; const { done, value } = await reader.read(); if (done) c.close(); else c.enqueue(value); },
  }, { highWaterMark: 0 });
  const hs = new Headers(r.headers);
  for (const [k, v] of Object.entries(headers)) hs.set(k, v);
  return { headers: hs, body: tracked } as unknown as NextRequest;
}

beforeEach(() => {
  h.perms = ["schedule:edit"];
  h.settings = { ...MERGE_SETTINGS_DEFAULTS };
  h.writes = [];
  h.bodyRead = false;
  h.rows = {};
  h.asked = {};
  h.staff = [];
  h.aliases = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
});
afterEach(() => { vi.useRealTimers(); });

describe("POST /api/schedule/merge/file-months", () => {
  it("answers the months the file holds, sorted and once each; writes nothing", async () => {
    const csv = "DATE,AA\n2027-01-15,OR\n2027-01-16,OR\n";
    const r = await POST(upload({ name: "jan.csv", body: csv }));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ months: [{ year: 2027, month: 1 }], unknownSheets: 0, identity: { kind: "new", name: "jan" }, sheets: 1, dates: { start: "2027-01-01", end: "2027-01-31" }, people: 0 });
    expect(h.writes).toEqual([]);
  });
  it("a sheet whose month cannot be told is counted, never guessed", async () => {
    const r = await POST(upload({ name: "x.csv", body: "DATE,AA\n01-15,OR\n" }));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ months: [], unknownSheets: 1, identity: { kind: "new", name: "x" }, sheets: 1, dates: null, people: 0 });
  });
  it("card #1018 L1: counts the people the file has a column for (initials or a remembered name), once each", async () => {
    h.staff = [{ id: "s1", initials: "AA", name: "Ann A" }, { id: "s2", initials: "BB", name: "Bo B" }, { id: "s3", initials: "CC", name: "Cy C" }];
    h.aliases = [{ staffId: "s2", alias: "Bo" }];
    const r = await POST(upload({ name: "jan.csv", body: "DATE,AA,bo,ZZ\n2027-01-15,OR,OR,OR\n2027-02-02,OR,OR,OR\n2027-02-03,OR,OR,OR\n" }));
    expect(r.status).toBe(200);
    const b = await r.json();
    expect(b.people).toBe(2);
    expect(b.sheets).toBe(1);
    expect(h.writes).toEqual([]);
  });
  it("someone who may not merge gets 403 and the upload is never read", async () => {
    h.perms = ["schedule:view"];
    const r = await POST(upload({ name: "jan.csv", body: "DATE,AA\n" }));
    expect(r.status).toBe(403);
    expect(h.bodyRead).toBe(false);
  });
  it("a declared size over the cap is refused (413) before the upload is read", async () => {
    const cap = (MERGE_SETTINGS_DEFAULTS.maxUploadMb as number) * MB + FORM_FIELDS_MAX;
    const r = await POST(upload({ name: "jan.csv", body: "DATE,AA\n" }, { "content-length": String(cap + 1) }));
    expect(r.status).toBe(413);
    expect(h.bodyRead).toBe(false);
  });
  it("a file over the File merge limit is refused (413)", async () => {
    h.settings = { ...MERGE_SETTINGS_DEFAULTS, maxUploadMb: 1 };
    const r = await POST(upload({ name: "big.csv", body: new Uint8Array(MB + 10) }));
    expect(r.status).toBe(413);
  });
  it("no file → 400", async () => {
    const r = await POST(upload());
    expect(r.status).toBe(400);
  });
  it("a file that cannot be read → 400 with the reader's reason", async () => {
    const r = await POST(upload({ name: "notes.pdf", body: "hello" }));
    expect(r.status).toBe(400);
    expect((await r.json()).error).toBe("Only .xlsx and .csv files can be imported.");
  });
});

describe("POST /api/schedule/merge/file-months: which file it is (card #993 P2)", () => {
  const csv = "DATE,AA\n2027-01-15,OR\n";
  const sha = createHash("sha256").update(csv).digest("hex");
  it("YoSched's merged download, saved again by the browser, is that download's file", async () => {
    h.rows.mergeExport = { findMany: [{ fileId: "f1", fileName: "Shared MD merged 2026-12-16.csv", exportedAt: new Date("2026-12-16T10:00:00Z"), rangeStart: new Date("2027-01-01T00:00:00Z"), rangeEnd: new Date("2027-01-31T00:00:00Z"), file: { name: "Shared MD" } }] };
    const r = await POST(upload({ name: "Shared MD merged 2026-12-16 (1).csv", body: csv }));
    expect((await r.json()).identity).toEqual({ kind: "export", fileId: "f1", name: "Shared MD", exportedAt: "2026-12-16T10:00:00.000Z", exportFileName: "Shared MD merged 2026-12-16.csv", range: { start: "2027-01-01", end: "2027-01-31" } });
    expect(h.asked["mergeExport.findMany"]).toEqual({ fileName: { in: ["Shared MD merged 2026-12-16 (1).csv", "Shared MD merged 2026-12-16.csv"] } });
  });
  it("the same bytes merged before: the file they were merged as, by the upload's hash", async () => {
    h.rows.mergeRun = { findFirst: { fileId: "f2", createdAt: new Date("2026-12-01T00:00:00Z"), file: { name: "Corey file" } } };
    const r = await POST(upload({ name: "anything.csv", body: csv }));
    expect((await r.json()).identity).toEqual({ kind: "same", fileId: "f2", name: "Corey file" });
    expect(h.asked["mergeRun.findFirst"]).toEqual({ fileHash: sha, fileId: { not: null } });
    expect(h.asked["mergeImport.findFirst"]).toEqual({ fileHash: sha });
  });
  it("a shown upload of the same bytes counts too, the newer of the two wins", async () => {
    h.rows.mergeRun = { findFirst: { fileId: "f2", createdAt: new Date("2026-12-01T00:00:00Z"), file: { name: "Old" } } };
    h.rows.mergeImport = { findFirst: { fileId: "f3", createdAt: new Date("2026-12-02T00:00:00Z"), file: { name: "New" } } };
    const r = await POST(upload({ name: "anything.csv", body: csv }));
    expect((await r.json()).identity).toEqual({ kind: "same", fileId: "f3", name: "New" });
  });
  it("a file of the same name, asked case-insensitively for the auto name", async () => {
    h.rows.mergeFile = { findMany: [{ id: "f4", name: "Shared MD" }] };
    const r = await POST(upload({ name: "shared md.csv", body: csv }));
    expect((await r.json()).identity).toEqual({ kind: "name", fileId: "f4", name: "Shared MD" });
    expect(h.asked["mergeFile.findMany"]).toEqual({ name: { equals: "shared md", mode: "insensitive" } });
  });
  it("the auto name follows the File merge name pattern in Settings", async () => {
    h.settings = { ...MERGE_SETTINGS_DEFAULTS, fileNamePattern: "{date} {original}" };
    const r = await POST(upload({ name: "2026-12-16 Shared MD.csv", body: csv }));
    expect((await r.json()).identity).toEqual({ kind: "new", name: "Shared MD" });
  });
  it("someone who may not merge learns nothing about known files", async () => {
    h.perms = ["schedule:view"];
    const r = await POST(upload({ name: "jan.csv", body: csv }));
    expect(r.status).toBe(403);
    expect(h.asked).toEqual({});
  });
  it("still writes nothing", async () => {
    h.rows.mergeFile = { findMany: [{ id: "f4", name: "jan" }] };
    await POST(upload({ name: "jan.csv", body: csv }));
    expect(h.writes).toEqual([]);
  });
});

// Card #1030 S3: a workbook carrying YoSched's export stamp is the file that export was made for,
// whatever it is called now. Still read only: the export is marked as saved by the review, not here.
describe("POST /api/schedule/merge/file-months: the export stamp (card #1030 S3)", () => {
  async function workbook(stamp: string | null): Promise<Uint8Array<ArrayBuffer>> {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("JAN 2027").addRow(["DATE", "AA"]);
    const bytes = new Uint8Array(await wb.xlsx.writeBuffer());
    if (stamp === null) return bytes as Uint8Array<ArrayBuffer>;
    const w = writeStamp(bytes, stamp);
    if (!w.ok) throw new Error(w.error);
    return new Uint8Array(w.bytes) as Uint8Array<ArrayBuffer>;
  }
  const kept = { fileId: "f9", fileName: "Shared MD.xlsx", exportedAt: new Date("2026-12-15T09:00:00Z"), rangeStart: new Date("2027-01-01T00:00:00Z"), rangeEnd: new Date("2027-01-31T00:00:00Z"), file: { name: "Shared MD" } };
  it("a renamed file is still the stamp's file, ahead of a same-named file and the same bytes", async () => {
    h.rows.mergeExport = { findUnique: kept };
    h.rows.mergeFile = { findMany: [{ id: "f4", name: "Renamed copy" }] };
    h.rows.mergeRun = { findFirst: { fileId: "f2", createdAt: new Date("2026-12-16T00:00:00Z"), file: { name: "Corey file" } } };
    const r = await POST(upload({ name: "Renamed copy.xlsx", body: await workbook(stampValue("x1")) }));
    expect(r.status).toBe(200);
    expect((await r.json()).identity).toEqual({ kind: "export", fileId: "f9", name: "Shared MD", exportedAt: "2026-12-15T09:00:00.000Z", exportFileName: "Shared MD.xlsx", range: { start: "2027-01-01", end: "2027-01-31" } });
    expect(h.asked["mergeExport.findUnique"]).toEqual({ id: "x1" });
    expect(h.writes).toEqual([]);
  });
  it("a stamp YoSched no longer keeps (or its file was forgotten) changes nothing: the usual rules decide", async () => {
    h.rows.mergeFile = { findMany: [{ id: "f4", name: "Renamed copy" }] };
    const r = await POST(upload({ name: "Renamed copy.xlsx", body: await workbook(stampValue("gone")) }));
    expect((await r.json()).identity).toEqual({ kind: "name", fileId: "f4", name: "Renamed copy" });
    expect(h.asked["mergeExport.findUnique"]).toEqual({ id: "gone" });
    expect(h.writes).toEqual([]);
  });
  it("an unreadable stamp or none asks nothing about exports by id", async () => {
    await POST(upload({ name: "a.xlsx", body: await workbook(null) }));
    await POST(upload({ name: "b.xlsx", body: await workbook("not-a-stamp") }));
    expect(h.asked["mergeExport.findUnique"]).toBeUndefined();
    expect(h.writes).toEqual([]);
  });
});
