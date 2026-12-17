import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #1029 S2: the Merge with a file dialog offers the workbook the person's spreadsheet sent. The bytes go
// through the SAME pickFile as a hand-picked file (so every merge step runs unchanged code), and a late
// answer (after close, after a hand-picked file, after a newer read) never shows an old line or picks a file.

const src = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
const body = (start: string, end: string) => {
  const i = src.indexOf(start);
  if (i < 0) throw new Error(`start marker not found: ${start}`);
  const j = src.indexOf(end, i);
  if (j < 0) throw new Error(`end marker not found after ${start}: ${JSON.stringify(end)}`);
  return src.slice(i, j);
};

describe("card #1029 S2: the sent workbook in the merge dialog", () => {
  it("Use it hands the checked bytes to pickFile, the hand picker's own path, and nothing else", () => {
    const take = body("async function takeSent(", "\n  }\n");
    expect(take).toMatch(/const got = await loadSentFile\(r, shown\);/);
    expect(take).toMatch(/if \(got\.kind === "file"\) \{ pickFile\(got\.file\); return; \}/);
    expect(take).not.toMatch(/setFile\(|readFileMonths\(/);
  });
  it("every answer is used only while its read is the newest and the dialog is open", () => {
    const take = body("async function takeSent(", "\n  }\n");
    expect(take.match(/if \(my !== sentSeq\.current \|\| !mounted\.current\) return;/g)?.length).toBe(2);
    expect(body("const readSent = useCallback(", "}, []);")).toMatch(/if \(my !== sentSeq\.current \|\| !mounted\.current\) return;/);
  });
  it("a hand-picked file and close both end a Use it still on its way", () => {
    expect(body("function pickFile(", "\n  }\n")).toMatch(/sentSeq\.current\+\+/);
    expect(body("const close = ", ";\n")).toMatch(/sentSeq\.current\+\+/);
  });
  it("a newer workbook than the line showed: nothing picked, the line read again, the person told", () => {
    const take = body("async function takeSent(", "\n  }\n");
    expect(take).toMatch(/got\.kind === "changed"[\s\S]*setNotice\("A newer workbook arrived[\s\S]*void readSent\(\);\s*return;/);
  });
  it("the line is drawn only from a whole meta answer and offers a keyboard-reachable button", () => {
    expect(body("const readSent = useCallback(", "}, []);")).toMatch(/setSent\(parseSentMeta\(r\.ok, b\)\)/);
    expect(src).toMatch(/<button type="button" data-merge-sent-use[^>]*onClick=\{\(\) => void takeSent\(sent\)\}/);
  });
});
