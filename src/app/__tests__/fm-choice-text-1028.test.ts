import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NEEDS_CHOICE_RULE } from "@/lib/file-merge-list";

// Card #1028 (review #7344 NOTE on card #1019): since 0.747.0 the kinds of change set to Ask each time in
// Settings › File import need a choice too, not only files that disagree and changes made on both sides.
// The Approve tooltip and the List's Conflicts title say so, from one shared sentence.
const src = (f: string) => readFileSync(join(__dirname, "..", f), "utf8");
const panel = src("merge-list-panel.tsx");
const grid = src("schedule-grid.tsx");
const settings = src("settings/file-merge-section.tsx");

describe("card #1028: the needs-a-choice wording follows Settings › File import", () => {
  it("names files that disagree and the Settings picks, by the label Settings shows", () => {
    expect(NEEDS_CHOICE_RULE).toBe("files that disagree, and the kinds of change set to Ask each time in Settings › File import");
    expect(settings).toContain('ask: "Ask each time"');
  });
  it("the old rule is gone from both places", () => {
    expect(panel).not.toContain("changes made on both sides");
    expect(grid).not.toContain("changes made on both sides");
  });
  it("the Conflicts filter title uses the shared sentence", () => {
    expect(panel).toContain('title: `Changes that need a choice: ${NEEDS_CHOICE_RULE}`');
  });
  it("the Approve tooltip uses the shared sentence", () => {
    const i = grid.indexOf("title: `Take the file's value in these cells (+).");
    expect(i).toBeGreaterThan(-1);
    const line = grid.slice(i, grid.indexOf("\n", i));
    expect(line).toContain("Needs a choice: ${NEEDS_CHOICE_RULE}.");
    expect(line).toContain('${fileBar.scope === "all" ? FM_SCOPE_HINT : ""}');
  });
});
