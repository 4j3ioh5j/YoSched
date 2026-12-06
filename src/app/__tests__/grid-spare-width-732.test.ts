import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// Card #732: on a schedule with few staff, the grid fills the window. With every column at
// a set width the browser spreads the spare width over all of them, so the Date and Day
// columns grew. The Date and Day columns keep their best-fit width; the staff columns
// share the spare width (they keep only a minimum width). The real layout is checked in a
// browser before review.

const SRC = path.resolve(__dirname, "..");
const grid = readFileSync(path.join(SRC, "schedule-grid.tsx"), "utf8");

/** The opening tag (up to the first ">" not inside {…}) that contains `marker`. */
function tagAround(src: string, marker: string, from = 0): string {
  const i = src.indexOf(marker, from);
  expect(i, marker).toBeGreaterThan(-1);
  const start = src.lastIndexOf("<", i);
  let depth = 0;
  for (let j = start; j < src.length; j++) {
    const c = src[j];
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === ">" && depth === 0) return src.slice(start, j + 1);
  }
  return src.slice(start);
}

const headStart = grid.indexOf("<thead");
const staffHeader = tagAround(grid, "key={p.id}", headStart);
const dateHeader = tagAround(grid, "data-date-col", headStart);
const dayHeader = tagAround(grid, "data-day-col", headStart);
const tableTag = tagAround(grid, "<table", grid.lastIndexOf("<table", headStart));

describe("card #732: spare width goes to the staff columns", () => {
  it("a staff column header has a minimum width but no set width", () => {
    expect(staffHeader).toContain("min-w-[44px]");
    expect(staffHeader).not.toMatch(/(^|[\s"`])w-\[44px\]/);
  });

  it("the Date and Day headers keep their set widths", () => {
    expect(dateHeader).toContain("width: DATE_COL_W");
    expect(dayHeader).toContain("width: dayColW(printLayout.dayColumnFormat)");
  });

  it("the grid fills the window only when there is a staff column to take the room", () => {
    expect(tableTag).toContain('gridStaff.length > 0 ? "w-full" : ""');
    expect(tableTag).not.toMatch(/className="[^"]*\bw-full\b/);
  });
});
