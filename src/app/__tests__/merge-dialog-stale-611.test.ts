import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #611 slice 4 review (#3600): a Check again still in flight must never overwrite picks made
// after it was sent. Every pick change bumps the request sequence and aborts the request; a reply
// lands only while its sequence number is still the newest.

const src = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
const body = (start: string, end: string) => { const i = src.indexOf(start); return src.slice(i, src.indexOf(end, i)); };

describe("the merge dialog drops stale replies", () => {
  it("a reply is used only while its request is the newest", () => {
    expect(body("async function post(", "\n  }\n")).toMatch(/if \(my !== seq\.current \|\| !mounted\.current\) return;/);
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
