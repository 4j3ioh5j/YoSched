import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #993 P1: the merge dialog's "Months to compare". The months a file holds arrive after the
// file is chosen; that reply is bound to the file it was asked for, never overrides a choice made
// since, and drops any review made from the old dates (review #7008). Every month, year or date
// control drops a pending review first, as the date inputs always did. A late /start reply never
// overrides months already chosen.

const src = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
const body = (start: string, end: string) => {
  const i = src.indexOf(start);
  if (i < 0) throw new Error(`start marker not found: ${start}`);
  const j = src.indexOf(end, i);
  if (j < 0) throw new Error(`end marker not found after ${start}: ${JSON.stringify(end)}`);
  return src.slice(i, j);
};

describe("the file's months", () => {
  const fm = () => body("async function readFileMonths(", "\n  }\n");
  it("each file asks again: a newer file makes the older reply stale, and the old request is aborted", () => {
    expect(fm()).toMatch(/const my = \+\+fmSeq\.current;\s*fmAbort\.current\?\.abort\(\);\s*touched\.current = false;/);
  });
  it("a reply is used only while its file is the newest and the dialog is open", () => {
    expect(fm()).toMatch(/if \(my !== fmSeq\.current \|\| !mounted\.current\) return;/);
  });
  it("it picks the months only when nothing was chosen since the file, and drops a review made from the old dates", () => {
    expect(fm()).toMatch(/if \(touched\.current \|\| months\.length === 0\) return;\s*invalidate\(\);\s*chosen\.current = true;\s*setSpan\(spanOf\(months\)\);\s*setMode\("months"\);/);
  });
  it("a refusal is said, never a silent pick", () => {
    expect(fm()).toMatch(/if \(!r\.ok\) \{ setFmNote\(`Could not tell which months the file holds: /);
  });
  it("choosing a file asks for its months", () => {
    // Card #1018 L1: the input and a drop both go through pickFile.
    expect(body("function pickFile(", "\n  }\n")).toMatch(/void readFileMonths\(f\)/);
    expect(body('<input type="file"', "/>")).toContain("pickFile(");
  });
  it("closing and unmounting abort the request", () => {
    expect(body("const close = ", ";\n")).toMatch(/fmAbort\.current\?\.abort\(\);/);
    expect(src).toMatch(/useEffect\(\(\) => \(\) => \{ mounted\.current = false; abort\.current\?\.abort\(\); fmAbort\.current\?\.abort\(\); \}, \[\]\);/);
  });
});

describe("the month, year and date controls", () => {
  it("choose() drops a pending review and marks the choice as the user's", () => {
    expect(body("const choose = ", ";\n")).toMatch(/\{ invalidate\(\); touched\.current = true; chosen\.current = true; f\(\); \}/);
  });
  it("every control changes the months, mode, year or dates only through choose()", () => {
    const fm = body("async function readFileMonths(", "\n  }\n");
    const start = body("setStart(b as Start);", "} catch");
    const lines = src.split("\n").filter((l) => /\bset(Span|Mode|Year|Dates)\(/.test(l));
    const loose = lines.filter((l) => !l.includes("choose(") && !fm.includes(l.trim()) && !start.includes(l.trim()));
    expect(loose).toEqual([]);
    expect(lines.filter((l) => l.includes("choose(")).length).toBe(5); // modes (one mapped line), chip, year, 2 dates
  });
  it("a late /start reply never overrides months already chosen", () => {
    expect(body("setStart(b as Start);", "} catch")).toMatch(/if \(b\.range && !chosen\.current\)/);
  });
  it("the Whole year menu always lists the year chosen (card #1002)", () => {
    expect(src).toMatch(/yearChoices\(start\.today, fileMonthList, year\)/);
  });
  it("Show (and More ▾'s reads) are refused past the server's 366 days, and say so", () => {
    expect(src.slice(src.indexOf("const showOff ="), src.indexOf(";", src.indexOf("const showOff =")))).toMatch(/\blong\b/);
    expect(src).toMatch(/moreMenuReads\(\{[^}]*\blong\b/);
    expect(src).toMatch(/Merge at most \{MAX_RANGE_DAYS\} days at a time\./);
  });
});
