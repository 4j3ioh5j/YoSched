import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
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
  return { prisma: new Proxy({}, { get: () => reads }) };
});

import { POST } from "../file-months/route";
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
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
});
afterEach(() => { vi.useRealTimers(); });

describe("POST /api/schedule/merge/file-months", () => {
  it("answers the months the file holds, sorted and once each; writes nothing", async () => {
    const csv = "DATE,AA\n2027-01-15,OR\n2027-01-16,OR\n";
    const r = await POST(upload({ name: "jan.csv", body: csv }));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ months: [{ year: 2027, month: 1 }], unknownSheets: 0 });
    expect(h.writes).toEqual([]);
  });
  it("a sheet whose month cannot be told is counted, never guessed", async () => {
    const r = await POST(upload({ name: "x.csv", body: "DATE,AA\n01-15,OR\n" }));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ months: [], unknownSheets: 1 });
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
    expect((await r.json()).error).toBe("Only .xlsx and .csv files can be merged.");
  });
});
