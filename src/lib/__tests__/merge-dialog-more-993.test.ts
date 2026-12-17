import { describe, it, expect } from "vitest";
import { agreedRecorded, moreMenuReads } from "@/lib/merge-show-now";
import { stagedMergeNote } from "@/lib/merge-skip";

// Card #993 P5-3: the dialog's second screen retires. Show is the only way the dialog records
// agreement, so an older stage server (no `agreed` in its reply, review #7168 W4) must be said.
describe("agreedRecorded: did this Show record where the file already agrees?", () => {
  it("a number (0 included) means the server recorded it", () => {
    expect(agreedRecorded({ agreed: 0 })).toBe(true);
    expect(agreedRecorded({ agreed: 12 })).toBe(true);
  });
  it("absent, null or not a number: an older server, nothing recorded", () => {
    expect(agreedRecorded({})).toBe(false);
    expect(agreedRecorded(null)).toBe(false);
    expect(agreedRecorded(undefined)).toBe(false);
    expect(agreedRecorded({ agreed: "3" })).toBe(false);
    expect(agreedRecorded({ agreed: null })).toBe(false);
    expect(agreedRecorded({ agreed: Number.NaN })).toBe(false);
    expect(agreedRecorded("ok")).toBe(false);
  });
});

describe("stagedMergeNote says when agreement was not recorded", () => {
  it("adds the older-server note, alone or with the others", () => {
    const n = stagedMergeNote({ pending: 3, notes: 0, agreementUnrecorded: true });
    expect(n).toMatch(/did not record where the file already agrees/);
    expect(n).toMatch(/first import/);
    const both = stagedMergeNote({ pending: 0, notes: 0, notImported: 2, notRemembered: "Not remembered: x", agreementUnrecorded: true });
    expect(both).toContain("Not remembered: x");
    expect(both).toContain("2 cells not imported");
    expect(both).toMatch(/did not record where the file already agrees/);
  });
  it("says nothing extra when it was recorded (or not asked)", () => {
    expect(stagedMergeNote({ pending: 3, notes: 0 })).toBeNull();
    expect(stagedMergeNote({ pending: 3, notes: 0, agreementUnrecorded: false })).toBeNull();
  });
});

describe("moreMenuReads: what opening More ▾ reads", () => {
  const ready = { file: true, idReady: true, rangeStart: "2026-01-01", rangeEnd: "2026-01-31", long: false, review: false, busy: false, preview: false, previewing: false };
  it("with a file and months chosen: the review (details, downloads) and the count", () => {
    expect(moreMenuReads(ready)).toEqual({ review: true, preview: true });
  });
  it("nothing without a file, a known file identity, both dates, or within the day limit", () => {
    const none = { review: false, preview: false };
    expect(moreMenuReads({ ...ready, file: false })).toEqual(none);
    expect(moreMenuReads({ ...ready, idReady: false })).toEqual(none);
    expect(moreMenuReads({ ...ready, rangeStart: "" })).toEqual(none);
    expect(moreMenuReads({ ...ready, rangeEnd: "" })).toEqual(none);
    expect(moreMenuReads({ ...ready, long: true })).toEqual(none);
  });
  it("never a second read of what is held or on its way", () => {
    expect(moreMenuReads({ ...ready, review: true })).toEqual({ review: false, preview: true });
    expect(moreMenuReads({ ...ready, busy: true })).toEqual({ review: false, preview: true });
    expect(moreMenuReads({ ...ready, preview: true })).toEqual({ review: true, preview: false });
    expect(moreMenuReads({ ...ready, previewing: true })).toEqual({ review: true, preview: false });
  });
});
