import { describe, it, expect } from "vitest";
import { eventText } from "../merge-timeline";
import type { TimelineEvent } from "@/lib/merge-timeline";

// Card #1038: an import's already-agreed count can be unavailable (null): its Show's agreement history is gone or
// was never recorded. The page says so, instead of showing nothing as it does for 0.

const at = "2027-01-04T10:00:00.000Z";
const imp = (agreed: number | null): TimelineEvent => ({
  kind: "import", id: "i", at, by: "Ann", fileName: "MD.xlsx", range: { start: "2027-01-01", end: "2027-01-31" },
  differences: 1, byClass: { conflict: 1 }, byStatus: { pending: 1 }, agreed, notImported: 0, keptYosched: 0, fate: "open", fateAt: null, cells: [],
});

describe("card #1038: the import's already-agreed count", () => {
  it("unavailable says the agreement history is unavailable", () => {
    const d = eventText(imp(null)).detail;
    expect(d).toContain("already-agreed values unknown: agreement history is unavailable");
    expect(d).not.toMatch(/\b0 values already agreed/);
  });
  it("0 shows no agreed part; a count shows it", () => {
    expect(eventText(imp(0)).detail).not.toMatch(/agreed|agreement/);
    expect(eventText(imp(3)).detail).toContain("3 values already agreed");
    expect(eventText(imp(1)).detail).toContain("1 value already agreed");
  });
});
