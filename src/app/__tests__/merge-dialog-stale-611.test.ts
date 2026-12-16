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
  it("cancelCheck bumps the sequence and aborts the request in flight", () => {
    expect(body("const cancelCheck", ";\n")).toMatch(/seq\.current\+\+;\s*abort\.current\?\.abort\(\);/);
  });
  it("every way of changing a pick calls cancelCheck first", () => {
    expect(body("const setPick", ";\n")).toMatch(/\{\s*cancelCheck\(\);\s*setPicks/);
    expect(body("const setAll", "};\n")).toMatch(/=>\s*\{\s*cancelCheck\(\);\s*setPicks/);
    // No other place sets picks from a pick control.
    const setters = [...src.matchAll(/setPicks\(/g)].length;
    expect(setters).toBe(3); // setPick, setAll, and the reply handler in post()
  });
});

// Review #3637: Apply cancels a merged-file download still in flight (it would lack the merge)
// and drops the old links; closing after Apply reloads, so the grid is never stale.
describe("the merge dialog after Apply", () => {
  it("Apply cancels pending downloads and old links before it starts", () => {
    const a = body("async function apply(", "\n  }\n");
    expect(a).toMatch(/dlSeq\.current\+\+;\s*dlAbort\.current\?\.abort\(\);\s*dlOutcome\.current\?\.release\(\);\s*dlOutcome\.current = null;\s*setDownload\(null\);/);
  });
  it("closing after Apply reloads the schedule, even after the dates or file changed since (#3640)", () => {
    expect(body("const close = ", ";\n")).toMatch(/if \(scheduleChanged\.current\) \{ window\.location\.reload\(\); return; \}/);
    expect(body("if (r.ok) {", "return;")).toMatch(/scheduleChanged\.current = true;/);
    // invalidate() (a date, file or mapping change) must never clear it.
    expect(body("const invalidate = useCallback", "}, [dropPreview])")).not.toMatch(/scheduleChanged/);
  });
});

// Review #3659: a recorded download appears in the "Mark as saved" list at once; an open
// history panel reloads after a confirmation.
describe("the merge dialog after a download or a confirmation", () => {
  it("adds the recorded download from the reply's header", () => {
    expect(body("async function downloadMerged(", "\n  }\n")).toMatch(/r\.headers\.get\("x-merge-export-id"\)[\s\S]*setReview\(/);
  });
  it("reloads an open history after a confirmation", () => {
    expect(body("async function confirmSaved(", "\n  }\n")).toMatch(/if \(historyOpen\) setHistoryRefresh\(\(n\) => n \+ 1\);/);
  });
});
