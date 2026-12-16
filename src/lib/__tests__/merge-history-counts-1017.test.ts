import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runCountsText } from "../../app/merge-history";

// Card #1017: a Show that only recorded where the file already agrees (counts.agreed) and a Mark as saved
// (direction confirm-export: counts.agreed + counts.skipped) were listed as "0 cells" in Merge history.
describe("runCountsText", () => {
  it("an agree-only Show says how many cells were agreed, not 0 cells", () => {
    expect(runCountsText({ placed: 0, removed: 0, agreed: 12 })).toBe("12 agreed");
  });

  it("a Mark as saved says what it agreed and what it skipped", () => {
    expect(runCountsText({ agreed: 3, skipped: 2 })).toBe("3 agreed, 2 skipped");
    expect(runCountsText({ agreed: 0, skipped: 1 })).toBe("1 skipped");
  });

  it("changed cells come first; agreed and rejected follow", () => {
    expect(runCountsText({ placed: 4, removed: 1, agreed: 7, rejected: 2 })).toBe("5 cells, 7 agreed, 2 rejected");
    expect(runCountsText({ placed: 1, removed: 0 })).toBe("1 cell");
    expect(runCountsText({ placed: 0, removed: 0, rejected: 3 })).toBe("3 rejected");
  });

  it("a run with nothing at all still says 0 cells", () => {
    expect(runCountsText({})).toBe("0 cells");
    expect(runCountsText({ placed: 0, removed: 0, agreed: 0 })).toBe("0 cells");
  });

  it("ignores counts that are not whole non-negative numbers (old or odd rows)", () => {
    expect(runCountsText({ placed: "x", agreed: -1, skipped: 2.5 } as never)).toBe("0 cells");
    expect(runCountsText(null as never)).toBe("0 cells");
  });

  it("the history row renders runCountsText", () => {
    const src = readFileSync(join(__dirname, "../../app/merge-history.tsx"), "utf8");
    expect(src).toMatch(/<td className="p-1">\{runCountsText\(h\.counts\)\}<\/td>/);
  });
});
