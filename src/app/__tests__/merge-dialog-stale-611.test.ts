import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #611 slice 4 review (#3600): a Check again still in flight must never overwrite picks made
// after it was sent. Every pick change bumps the request sequence and aborts the request; a reply
// lands only while its sequence number is still the newest.

const src = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
// A marker that is not found fails the test (a missing end once read to the end of the file).
const body = (start: string, end: string) => {
  const i = src.indexOf(start);
  if (i < 0) throw new Error(`start marker not found: ${start}`);
  const j = src.indexOf(end, i);
  if (j < 0) throw new Error(`end marker not found after ${start}: ${JSON.stringify(end)}`);
  return src.slice(i, j);
};

describe("the merge dialog drops stale replies", () => {
  it("a reply is used only while its request is the newest", () => {
    expect(body("async function post(", "\n  }\n")).toMatch(/if \(my !== seq\.current \|\| !mounted\.current\) return null;/); // card #993 P3a: null, never a stale review
  });
  // Card #993 P5-3: picks, Check again and Apply are gone with the second screen.
  it("no picks are sent or kept any more", () => {
    expect(src).not.toMatch(/setPicks\(|cancelCheck|form\.set\("picks"/);
  });
});

// Card #993 P5-3: nothing in the dialog changes the schedule any more (an Undo is the page's own
// onUndone), so closing never reloads.
describe("closing the merge dialog", () => {
  it("never reloads", () => {
    expect(body("const close = ", ";\n")).not.toMatch(/reload|scheduleChanged/);
  });
});

// Review #3659: a recorded download appeared in the "Mark as saved" list at once. Card #1030 S2: the file
// is exported from Export, so the list is read from the review only. Card #993 P5-3: the history is its
// own window (it loads when opened); a confirmation drops what was read.
describe("the import dialog after a confirmation", () => {
  it("card #1030 S2: makes no export of its own", () => {
    expect(src).not.toContain("async function downloadMerged(");
    expect(src).not.toContain("x-merge-export-id");
  });
  it("a confirmation drops the review (and with it the panel)", () => {
    expect(body("async function confirmSaved(", "\n  }\n")).toMatch(/invalidate\(\);/);
  });
});
