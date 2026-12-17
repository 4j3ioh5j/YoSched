import { describe, it, expect } from "vitest";
import {
  parseExportLayout, effectiveLayout, scopeWindows, scopeDates, originalScopeError, identifyWorkbook, countWaiting, readWaiting,
  waitingWarning, originalForm, requestOriginal, NOT_KNOWN, OLDER_SERVER,
} from "../export-original";
import type { PendingView } from "../file-change-marks";

// Card #1030 S2: Export "In the original file's layout": the dialog's steps without rendering.

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const file = () => new File([new Uint8Array([1, 2, 3])], "MD.xlsx");

function view(imports: { id: string; fileId: string }[], cells: { importId: string; staffId: string; date: string }[], truncated = false): PendingView {
  return {
    imports: imports.map((i) => ({ ...i, fileLabel: "MD", fileName: "MD.xlsx", stagedAt: "", stagedBy: "" })),
    cells: cells.map((c, n) => ({ ...c, id: `c${n}`, class: "file", proposal: { kind: "off" }, proposalKey: "", baselineKnown: true, baseline: null, yoschedAtStage: null, dedIds: [], revision: "r", now: null, version: null, changedSince: false })) as unknown as PendingView["cells"],
    notes: [], truncated,
  };
}

describe("layout choice", () => {
  it("only 'original' is the original layout; junk, missing and blocked storage are YoSched's", () => {
    expect(parseExportLayout("original")).toBe("original");
    for (const v of ["yosched", "Original", "", null, undefined, 1, {}]) expect(parseExportLayout(v)).toBe("yosched");
  });
  it("review #7396 W2: a person who may not import never gets the original layout", () => {
    expect(effectiveLayout("original", false)).toBe("yosched");
    expect(effectiveLayout("original", true)).toBe("original");
    expect(effectiveLayout("yosched", true)).toBe("yosched");
  });
});

describe("scope", () => {
  it("one window per month, first to last day (leap February too)", () => {
    expect(scopeWindows({ kind: "range", from: { year: 2028, month: 0 }, to: { year: 2028, month: 1 } })).toEqual([
      { start: "2028-01-01", end: "2028-01-31" }, { start: "2028-02-01", end: "2028-02-29" },
    ]);
    expect(scopeDates({ kind: "year", year: 2027 })).toEqual({ start: "2027-01-01", end: "2027-12-31" });
    expect(scopeDates({ kind: "month", year: 2027, month: 13 })).toBeNull();
  });
  it("a whole year fits the route's 366 days; 13 months do not, and say so before any request", () => {
    expect(originalScopeError({ kind: "year", year: 2028 })).toBeNull();
    expect(originalScopeError({ kind: "month", year: 2027, month: 4 })).toBeNull();
    expect(originalScopeError({ kind: "range", from: { year: 2027, month: 0 }, to: { year: 2028, month: 0 } })).toMatch(/at most 366 days \(12 months\)/);
    expect(originalScopeError({ kind: "range", from: { year: 2027, month: 5 }, to: { year: 2027, month: 1 } })).toMatch(/must not be before/);
  });
});

describe("identifyWorkbook", () => {
  it("a known file (same, by name or an export) gives its id; a new one is not known", async () => {
    const asked: string[] = [];
    const f = (identity: unknown): Fetch => async (url, init) => { asked.push(url); expect((init?.body as FormData).get("file")).toBeInstanceOf(Blob); return json({ identity, months: [] }); };
    expect(await identifyWorkbook(f({ kind: "same", fileId: "f1", name: "MD" }), file())).toEqual({ kind: "known", fileId: "f1", name: "MD" });
    expect(await identifyWorkbook(f({ kind: "name", fileId: "f2", name: "MD" }), file())).toEqual({ kind: "known", fileId: "f2", name: "MD" });
    expect(await identifyWorkbook(f({ kind: "export", fileId: "f3", name: "MD", exportedAt: "2026-12-01T00:00:00Z", exportFileName: "MD merged.xlsx" }), file())).toMatchObject({ kind: "known", fileId: "f3" });
    expect(await identifyWorkbook(f({ kind: "new", name: "MD" }), file())).toEqual({ kind: "new", name: "MD" });
    expect(asked.every((u) => u === "/api/schedule/merge/file-months")).toBe(true);
    expect(NOT_KNOWN).toMatch(/Import it once/);
  });
  it("a refusal, an unreadable identity or a failed request is 'failed', never a file", async () => {
    expect(await identifyWorkbook(async () => json({ error: "You don't have permission to import a file into the schedule." }, 403), file())).toEqual({ kind: "failed", message: "Could not read the workbook: You don't have permission to import a file into the schedule." });
    expect((await identifyWorkbook(async () => json({ identity: { kind: "same" } }), file())).kind).toBe("failed");
    expect((await identifyWorkbook(async () => { throw new Error("offline"); }, file())).kind).toBe("failed");
  });
  it("an abort is passed on (the dialog drops it), never shown as a failure", async () => {
    await expect(identifyWorkbook(async () => { throw new DOMException("x", "AbortError"); }, file())).rejects.toThrow();
  });
});

describe("waiting changes (review #7396 W1)", () => {
  it("counts the chosen file's people-and-days only, across every month read", () => {
    const a = view([{ id: "i1", fileId: "f1" }, { id: "i2", fileId: "f2" }], [
      { importId: "i1", staffId: "s1", date: "2027-01-03" }, { importId: "i1", staffId: "s1", date: "2027-01-03" },
      { importId: "i2", staffId: "s2", date: "2027-01-04" },
    ]);
    const b = view([{ id: "i1", fileId: "f1" }], [{ importId: "i1", staffId: "s3", date: "2027-02-01" }], true);
    expect(countWaiting([a, b], "f1")).toEqual({ count: 2, truncated: true });
    expect(countWaiting([a], "f2")).toEqual({ count: 1, truncated: false });
  });
  it("reads every month of the scope, not the month on screen: a change in November of a year export counts", async () => {
    const asked: string[] = [];
    const f: Fetch = async (url) => {
      asked.push(url);
      return json(url.includes("2027-11-01") ? view([{ id: "i1", fileId: "f1" }], [{ importId: "i1", staffId: "s1", date: "2027-11-20" }]) : view([], []));
    };
    expect(await readWaiting(f, { kind: "year", year: 2027 }, "f1")).toEqual({ kind: "count", count: 1, truncated: false });
    expect(asked).toHaveLength(12);
    expect(asked[0]).toBe("/api/schedule/merge/pending?start=2027-01-01&end=2027-01-31");
  });
  it("one failed, refused or unreadable month makes it unknown, never 0", async () => {
    let n = 0;
    expect(await readWaiting(async () => (++n === 2 ? json({ error: "x" }, 500) : json(view([], []))), { kind: "year", year: 2027 }, "f1")).toEqual({ kind: "unknown" });
    expect(await readWaiting(async () => json({ imports: "no" }), { kind: "month", year: 2027, month: 0 }, "f1")).toEqual({ kind: "unknown" });
    expect(await readWaiting(async () => { throw new Error("offline"); }, { kind: "month", year: 2027, month: 0 }, "f1")).toEqual({ kind: "unknown" });
    expect(await readWaiting(async () => json(view([], [])), { kind: "month", year: 2027, month: 12 }, "f1")).toEqual({ kind: "unknown" });
  });
  it("the warning: none at 0; a count (or more when cut short); unknown says so", () => {
    expect(waitingWarning(null)).toBeNull();
    expect(waitingWarning({ kind: "count", count: 0, truncated: false })).toBeNull();
    expect(waitingWarning({ kind: "count", count: 1, truncated: false })).toBe("1 change is still waiting in these months; the file will get YoSched's values in those cells. Export anyway?");
    expect(waitingWarning({ kind: "count", count: 3, truncated: true })).toMatch(/^3 or more changes are still waiting/);
    expect(waitingWarning({ kind: "unknown" })).toMatch(/could not tell whether changes from this file are still waiting/);
  });
  it("review #7400 W1: a read cut short with none of this file's changes is unknown, never 'nothing waiting'", async () => {
    // Other files' changes can fill the route's cap and leave this file's out of the read.
    expect(waitingWarning({ kind: "count", count: 0, truncated: true })).toBe(waitingWarning({ kind: "unknown" }));
    const cut = { ...view([{ id: "i2", fileId: "f2" }], [{ importId: "i2", staffId: "s1", date: "2027-01-02" }]), truncated: true };
    const w = await readWaiting(async () => json(cut), { kind: "month", year: 2027, month: 0 }, "f1");
    expect(w).toEqual({ kind: "count", count: 0, truncated: true });
    expect(waitingWarning(w)).toMatch(/could not tell whether changes from this file are still waiting/);
  });
});

describe("the request", () => {
  it("the held import's form keeps its file and choices; the scope's dates, the file id and layout=original replace its own", () => {
    const held = new FormData();
    held.set("file", file(), "MD.xlsx"); held.set("rangeStart", "2026-05-01"); held.set("rangeEnd", "2026-05-31"); held.set("fileId", "f1"); held.set("columns", "{\"a\":1}");
    const f = originalForm({ held, fileId: "f1", dates: { start: "2027-01-01", end: "2027-12-31" } });
    expect(f.get("columns")).toBe("{\"a\":1}");
    expect(f.getAll("rangeStart")).toEqual(["2027-01-01"]);
    expect(f.getAll("rangeEnd")).toEqual(["2027-12-31"]);
    expect(f.getAll("fileId")).toEqual(["f1"]);
    expect(f.get("layout")).toBe("original");
    expect(f.get("file")).toBeInstanceOf(Blob);
    expect(held.get("rangeStart")).toBe("2026-05-01"); // the held form is not changed
  });
  it("a picked workbook: its file, the identified id, the dates and layout=original", () => {
    const f = originalForm({ file: file(), fileId: "f2", dates: { start: "2027-01-01", end: "2027-01-31" } });
    expect((f.get("file") as File).name).toBe("MD.xlsx");
    expect(f.get("fileId")).toBe("f2");
    expect(f.get("layout")).toBe("original");
  });
  it("downloads only what the server says it wrote in the original layout", async () => {
    const ok = await requestOriginal(async () => new Response(new Uint8Array([7]), { headers: { "X-Export-Layout": "original", "content-type": "x/y", "content-disposition": "attachment; filename=\"MD merged.xlsx\"" } }), new FormData(), (cd) => /filename="([^"]+)"/.exec(cd ?? "")?.[1] ?? "?");
    expect(ok).toEqual({ ok: true, name: "MD merged.xlsx", mime: "x/y", bytes: new Uint8Array([7]) });
    // An older server: no header (or YoSched's layout) → no file, and the page says to reload.
    expect(await requestOriginal(async () => new Response(new Uint8Array([7])), new FormData(), () => "n")).toEqual({ ok: false, message: OLDER_SERVER });
    expect(await requestOriginal(async () => new Response(new Uint8Array([7]), { headers: { "X-Export-Layout": "yosched" } }), new FormData(), () => "n")).toEqual({ ok: false, message: OLDER_SERVER });
    expect(await requestOriginal(async () => json({ error: "Nothing was compared yet." }, 400), new FormData(), () => "n")).toEqual({ ok: false, message: "Nothing was compared yet." });
  });
});
