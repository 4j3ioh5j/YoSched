import { describe, it, expect } from "vitest";
import { notImportedText, pendingNotImported, stagedMergeNote } from "../merge-skip";

// Card #993 P3c: the cells "Don't import" left unread are said, on the FM bar and, for an upload with
// nothing else to show (stored closed, so not in the pending list), in a note the schedule keeps
// after the dialog closes (review #7115 W4).
describe("notImportedText", () => {
  it("one and many", () => {
    expect(notImportedText(1)).toBe("1 cell not imported: set to Don't import.");
    expect(notImportedText(3)).toBe("3 cells not imported: set to Don't import.");
  });
});

describe("pendingNotImported", () => {
  it("sums the open imports; an older server's (absent) counts 0", () => {
    expect(pendingNotImported([])).toBe(0);
    expect(pendingNotImported([{ notImported: 2 }, {}, { notImported: 5 }])).toBe(7);
  });
  it("ignores what is not a count", () => {
    expect(pendingNotImported([{ notImported: Number.NaN }, { notImported: -4 }, { notImported: 1.5 }, { notImported: "3" as unknown as number }, { notImported: 2 }])).toBe(2);
  });
});

describe("stagedMergeNote", () => {
  it("nothing to say", () => {
    expect(stagedMergeNote({ pending: 0, notes: 0 })).toBeNull();
    expect(stagedMergeNote({ pending: 4, notes: 0, notImported: 0 })).toBeNull();
  });
  it("an upload with changes: its count is on the bar (from the pending list), not in the note", () => {
    expect(stagedMergeNote({ pending: 4, notes: 0, notImported: 3 })).toBeNull();
    expect(stagedMergeNote({ pending: 0, notes: 1, notImported: 3 })).toBeNull();
  });
  it("an empty upload (stored closed): the count is the note (W4)", () => {
    expect(stagedMergeNote({ pending: 0, notes: 0, notImported: 3 })).toBe("Nothing to show from the file. 3 cells not imported: set to Don't import.");
  });
  it("with pairings not remembered: both, the pairings first", () => {
    expect(stagedMergeNote({ pending: 0, notes: 0, notImported: 1, notRemembered: "Not remembered: x" })).toBe("Not remembered: x · Nothing to show from the file. 1 cell not imported: set to Don't import.");
    expect(stagedMergeNote({ pending: 2, notes: 0, notImported: 1, notRemembered: "Not remembered: x" })).toBe("Not remembered: x");
  });
});
