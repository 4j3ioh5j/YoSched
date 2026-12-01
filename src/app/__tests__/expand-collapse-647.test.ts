import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #647: the "Print columns" toggle is named for what it does: "Collapse" while every column
// shows, "Expand" while only the printed columns show. Nothing else about the view changes.
const grid = readFileSync(join(__dirname, "../schedule-grid.tsx"), "utf8");
const settings = readFileSync(join(__dirname, "../settings/settings-page.tsx"), "utf8");

describe("Expand / Collapse button (card #647)", () => {
  it("the button's label names the action", () => {
    expect(grid).toMatch(/\{printColumnsOnly \? "Expand" : "Collapse"\}/);
    expect(grid).not.toMatch(/>\s*Print columns\s*</);
  });
  it("its hover text explains both states", () => {
    expect(grid).toContain("Collapsed: only the columns that print (print, PDF, Excel). Click to show every column.");
    expect(grid).toContain("Collapse to the columns that print (print, PDF, Excel)");
  });
  it("Settings names the collapsed view, not the print columns view", () => {
    expect(settings).not.toContain("the schedule's print columns view");
    expect(settings).toContain("the schedule's collapsed view");
  });
});
