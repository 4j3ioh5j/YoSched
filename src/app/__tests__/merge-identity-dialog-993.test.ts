import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #993 P2: the merge dialog names the file by itself. The file-months reply says which file
// in YoSched the upload is (src/lib/merge-file-name.ts resolveIdentity decides, tested there); the
// dialog shows it on one "File in YoSched" line with a Change button, and asks for nothing else.
// "Show on the schedule" is never blocked on a name.

const src = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
const body = (start: string, end: string) => {
  const i = src.indexOf(start);
  if (i < 0) throw new Error(`start marker not found: ${start}`);
  const j = src.indexOf(end, i);
  if (j < 0) throw new Error(`end marker not found after ${start}: ${JSON.stringify(end)}`);
  return src.slice(i, j);
};

describe("the file in YoSched", () => {
  it("comes from resolveIdentity, fed by the reply, the choice under Change and /start", () => {
    expect(src).toMatch(/const \{ autoName, auto, fileChoices, fileId, newName, ready: idReady \} = resolveIdentity\(\{ uploadName: file\?\.name \?\? null, ident, choice, start, made \}\);/);
    expect(src).not.toMatch(/useState\(""\);\s*\n\s*const \[columns/); // the old fileId state is gone
    expect(src).not.toMatch(/setFileId|setNewFileName/);
  });
  it("the reply's identity is taken only while its file is the newest; anything else is read in the browser", () => {
    const fm = body("async function readFileMonths(", "\n  }\n");
    const guard = fm.indexOf("if (my !== fmSeq.current || !mounted.current) return;");
    const set = fm.indexOf('setIdent({ value: (r.ok && parseIdentity(b?.identity)) || "fallback" });');
    expect(guard).toBeGreaterThan(0);
    expect(set).toBeGreaterThan(guard);
    // A failed request (not an abort for a newer file) falls back too, inside the same guard.
    expect(fm).toMatch(/if \(my === fmSeq\.current && mounted\.current && !\(e instanceof DOMException && e\.name === "AbortError"\)\) \{\s*setIdent\(\{ value: "fallback" \}\);/);
  });
  it("choosing a file forgets the earlier file's identity, choice and open Change", () => {
    expect(body('<input type="file"', "/>")).toMatch(/setIdent\(null\); setChoice\(null\); setChanging\(false\); const f = e\.target\.files\?\.\[0\] \?\? null; setFile\(f\); void readFileMonths\(f\);/);
  });
  it("shows one line with the name, how it was known, and Change", () => {
    const line = body("{file && (() => {", "})()}");
    expect(line).toMatch(/identityLine\(\{ auto, choice, files: fileChoices, autoName \}/);
    expect(line).toContain("File in YoSched");
    expect(line).toMatch(/>Change<\/button>/);
  });
  it("the file list and the name box only under Change", () => {
    expect(src).toMatch(/\{file && changing && \(\s*<label className="flex flex-col gap-1">Which file is this\?/);
    expect(src).toMatch(/\{file && changing && fileId === "" && \(\s*<label className="flex flex-col gap-1">Name\n/);
    expect(src).not.toContain("Name it, to merge with it again");
  });
  it("the Change list holds a file the server recognized even when /start does not (review #7034)", () => {
    expect(body("Which file is this?", "</select>")).toMatch(/\{fileChoices\.map\(\(f\) => <option key=\{f\.id\} value=\{f\.id\}>\{f\.name\}<\/option>\)\}/);
  });
  it("choosing under Change drops the review (a review is bound to its file)", () => {
    expect(body("Which file is this?", "</select>")).toMatch(/onChange=\{\(e\) => \{ const v = e\.target\.value; invalidate\(\); setChoice\(\{ fileId: v, name: v \? "" : autoName, by: "user" \}\); \}\}/);
  });
  it("an emptied name box shows the file's own name, which is what is sent", () => {
    expect(body("<label className=\"flex flex-col gap-1\">Name\n", "/>")).toMatch(/placeholder=\{autoName\}/);
  });
});

describe("never blocked on a name", () => {
  it("named needs no typing: the name sent falls back to the file's own", () => {
    expect(src).toMatch(/const named = fileId !== "" \|\| newName !== "";/);
    for (const fn of ["async function stage(", "async function apply("]) {
      expect(body(fn, "\n  }\n")).toMatch(/const sentName = newName;\s*if \(fileId === "" && sentName\) form\.set\("newFileName", sentName\);/);
    }
  });
  it("Compare and Show on the schedule wait while the file is being read", () => {
    // Card #993 P3a: Compare here first (under More) and the one Show on schedule button.
    expect(src).toMatch(/disabled=\{!file \|\| !idReady \|\| !range\.start/);
    expect(src.slice(src.indexOf("const showOff ="), src.indexOf(";", src.indexOf("const showOff =")))).toMatch(/!idReady/);
    const show = src.slice(src.lastIndexOf("<button", src.indexOf('onClick={() => void stage(review, "stay")}')), src.indexOf('onClick={() => void stage(review, "stay")}'));
    expect(show).toMatch(/!idReady/);
  });
  it("the old 'name it first' texts are gone", () => {
    expect(src).not.toContain("Give the file a name first");
    expect(src).not.toContain("Give the file a name to remember");
  });
  it("a file made by Show or Apply is kept as the choice, so the next Show uses it", () => {
    for (const fn of ["async function stage(", "async function apply("]) {
      expect(body(fn, "\n  }\n")).toMatch(/setChoice\(\{ fileId: id, name, by: "made" \}\);/);
    }
  });
  // Review #7049 WARNING: a made file stays under Change after another file is chosen, though
  // /start (read once, maybe before the file was made) does not list it.
  it("a file made by Show or Apply joins the dialog's own list, kept for the dialog's life", () => {
    expect(src).toMatch(/const \[made, setMade\] = useState<readonly \{ id: string; name: string \}\[\]>\(\[\]\);/);
    for (const fn of ["async function stage(", "async function apply("]) {
      const f = body(fn, "\n  }\n");
      expect(f).toMatch(/setMade\(\(m\) => \(m\.some\(\(f\) => f\.id === id\) \? m : \[\.\.\.m, \{ id, name \}\]\)\);/);
      expect(f).not.toMatch(/setStart\(/); // the made file no longer rides /start's list
    }
    // Choosing another upload keeps the list: those files exist in YoSched.
    expect(body('<input type="file"', "/>")).not.toMatch(/setMade/);
  });
});

describe("a name taken by another file", () => {
  it("Show and Apply point to Change, where the file list now is", () => {
    for (const f of ["../../lib/merge-stage.ts", "../../lib/merge-apply.ts"]) {
      expect(readFileSync(join(__dirname, f), "utf8")).toMatch(/already exists\. Choose it under Change\.` \}\);/);
    }
  });
});
