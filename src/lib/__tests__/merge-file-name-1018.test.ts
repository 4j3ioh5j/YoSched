import { describe, it, expect } from "vitest";
import { parseIdentity, recognizeFile } from "../merge-file-name";

// Card #1018 L1: a file recognized as YoSched's merged download carries the download's dates, for the
// Export file box ("Exported Dec 15, 2026 12:41 · Jan 1 – Jan 31, 2027"). Additive: an older server
// sends none and the identity still parses; a malformed range is dropped, never shown.

const at = (s: string) => new Date(s);

describe("recognizeFile: the download's dates", () => {
  it("passes the recognized download's range through", () => {
    const r = recognizeFile({
      uploadName: "SCHEDULE_2027-01.xlsx", autoName: "SCHEDULE_2027-01", hashed: [], files: [],
      exports: [{ fileId: "f1", fileName: "SCHEDULE_2027-01.xlsx", exportedAt: at("2026-12-15T12:41:00Z"), fileLabel: "Jan file", range: { start: "2027-01-01", end: "2027-01-31" } }],
    });
    expect(r).toEqual({ kind: "export", fileId: "f1", name: "Jan file", exportedAt: "2026-12-15T12:41:00.000Z", exportFileName: "SCHEDULE_2027-01.xlsx", range: { start: "2027-01-01", end: "2027-01-31" } });
  });
  it("without a range: no range key", () => {
    const r = recognizeFile({
      uploadName: "a.xlsx", autoName: "a", hashed: [], files: [],
      exports: [{ fileId: "f1", fileName: "a.xlsx", exportedAt: at("2026-12-15T12:41:00Z"), fileLabel: "A" }],
    });
    expect(r).not.toHaveProperty("range");
  });
});

describe("parseIdentity: the range", () => {
  const base = { kind: "export", fileId: "f1", name: "A", exportedAt: "2026-12-15T12:41:00.000Z", exportFileName: "a.xlsx" };
  it("keeps a well-formed range", () => {
    expect(parseIdentity({ ...base, range: { start: "2027-01-01", end: "2027-01-31" } })).toEqual({ ...base, range: { start: "2027-01-01", end: "2027-01-31" } });
  });
  it("an older server's identity (no range) still parses", () => {
    expect(parseIdentity(base)).toEqual(base);
  });
  it("drops a malformed range but keeps the identity", () => {
    for (const range of [null, "x", { start: "2027-1-1", end: "2027-01-31" }, { start: "2027-01-01" }]) {
      expect(parseIdentity({ ...base, range })).toEqual(base);
    }
  });
});
