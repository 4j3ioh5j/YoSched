import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #993 P3b (mockup M1b): one "Reconcile the following discrepancies" list in "Merge with a file".
// The decisions are unit-tested in src/lib (merge-reconcile, merge-skip); these pin the wiring.
const grid = readFileSync(join(__dirname, "../schedule-grid.tsx"), "utf8");
const dialog = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
const body = (src: string, start: string, end: string) => { const i = src.indexOf(start); expect(i).toBeGreaterThan(-1); return src.slice(i, src.indexOf(end, i)); };
const block = () => body(dialog, "data-merge-reconcile", "data-merge-asks");

describe("the reconcile list", () => {
  it("one block, one row per question, no Remember checkbox and no per-block Compare buttons", () => {
    const b = block();
    expect(b).toContain("Reconcile the following discrepancies:");
    expect(b).not.toContain('type="checkbox"');
    for (const gone of ["Compare with these columns", "Compare with these codes", "Compare with these names", ">Compare again</button>", "Leave unread", "Leave unmatched", "Ignore this column"]) {
      expect(dialog).not.toContain(gone);
    }
    expect(dialog).not.toMatch(/setRemember(Code|Name)?\(/);
    expect(b).toMatch(/Pair \{isShift \? "shift" : "staff"\} &quot;\{row\.text\}&quot; with/);
    expect(b).toContain("Pair column &quot;{row.text}&quot; with");
    expect(b).toMatch(/Pair column\s*<select/);
    expect(b).toContain("with Date (&quot;{row.text}&quot;)");
  });
  it("Choose… first; Don't import last on shifts, staff and columns (MERGE_SKIP / ignore), never on the date", () => {
    const b = block();
    expect(b.match(/<option value="">Choose…<\/option>/g)).toHaveLength(2);
    expect(b).toContain('<option value={JSON.stringify("")}>Choose…</option>');
    expect(b).toContain("<option value={MERGE_SKIP}>Don&apos;t import</option>");
    expect(b).toContain('<option value={JSON.stringify({ kind: "ignore" })}>Don&apos;t import</option>');
    expect(body(b, 'data-merge-row="date"', "</label>")).not.toContain("Don&apos;t import");
  });
  it("rows come from the kept review; Show waits for a choice on each", () => {
    expect(dialog).toMatch(/const askRows = kept \? reconcileRows\(reconcileQ\(kept\), rstate\) : \[\];/);
    expect(dialog).toMatch(/const left = rowsLeft\(askRows\);/);
    expect(body(dialog, "const showOff =", ";")).toContain("left > 0");
    expect(body(dialog, "async function showNow(", "\n  }\n")).toMatch(/\|\| left > 0\) return;/);
    expect(body(dialog, "data-merge-asks", "</div>")).toMatch(/left > 0 \? leftText\(left\)/);
  });
  it("a chosen column stays listed after the compare (the server matches it)", () => {
    const p = body(dialog, "async function post(", "\n  }\n");
    expect(p).toMatch(/const stillChosenCols = \(kept\?\.unmatched \?\? \[\]\)\.filter\(\(u\) => columns\[u\.header\] !== undefined && !rv\.unmatched\.some/);
    expect(p).toMatch(/setKept\(\{ unmatched: \[\.\.\.rv\.unmatched, \.\.\.stillChosenCols\],/);
  });
  it("without permission to edit Settings: one gray line, nothing remembered", () => {
    expect(block()).toContain("Your pairings apply to this merge only: remembering them needs permission to edit Settings.");
    expect(body(dialog, "async function post(", "\n  }\n")).toMatch(/mayRemember: !!kept\.mayRemember/);
  });
});

describe("remembering", () => {
  it("one PUT to the pairing route per pairing, before the compare; the old list saves are gone", () => {
    const p = body(dialog, "async function post(", "\n  }\n");
    expect(p).toMatch(/pairingsToRemember\(reconcileQ\(kept\), \{ codes, names, columns, dateCols \}/);
    expect(p).toMatch(/for \(const p of toRemember\) \{\n\s*const s = await fetch\("\/api\/settings\/file-merge\/pairing", \{ method: "PUT"[^\n]*body: JSON\.stringify\(p\), signal: ac\.signal \}\);/);
    expect(p.indexOf("/api/settings/file-merge/pairing")).toBeLessThan(p.indexOf("/api/schedule/merge/review"));
    expect(p).not.toContain("/api/settings/file-merge/aliases");
    expect(p).not.toContain("/api/settings/file-merge/code-aliases");
  });
  it("a refused one (an older server: 404) is said, and the compare still runs", () => {
    const p = body(dialog, "async function post(", "\n  }\n");
    expect(p).toMatch(/s\.status === 404 \? "this YoSched cannot remember pairings yet"/);
    expect(p).toMatch(/const note = refused\.length \? `Not remembered: \$\{refused\.join\("; "\)\}` : null;/);
    expect(p).toMatch(/notRememberedRef\.current = note;[^\n]*\n\s*setRememberNote\(note\);/);
    // No return between the saves and the compare except the stale check.
    const between = p.slice(p.indexOf("for (const p of toRemember)"), p.indexOf("/api/schedule/merge/review"));
    expect(between.match(/return/g)).toHaveLength(1);
    expect(between).toMatch(/if \(my !== seq\.current \|\| !mounted\.current\) return null;/);
  });
  it("review #7102: the note reaches the schedule's bar when Show closes the dialog, and stays until dismissed", () => {
    const st = body(dialog, "async function stage(", "\n  }\n");
    expect(st).toMatch(/\.\.\.\(o\.close && notRememberedRef\.current \? \{ notRemembered: notRememberedRef\.current \} : \{\}\)/);
    expect(grid).toMatch(/if \(r\.notRemembered\) setMergeNote\(r\.notRemembered\);/);
    const bar = body(grid, "{mergeNote && (", "</span>");
    expect(bar).toContain("data-merge-note");
    expect(bar).toMatch(/aria-label="Dismiss" title="Dismiss" onClick=\{\(\) => setMergeNote\(null\)\}/);
    // A new file starts without the earlier note.
    expect(dialog).toMatch(/setRememberNote\(null\); notRememberedRef\.current = null;/);
  });
});

describe("the compare and stage forms are unchanged (an old server reads them as before)", () => {
  it("the same keys, sent only when set", () => {
    for (const fn of ["async function post(", "async function stage("]) {
      const f = body(dialog, fn, "\n  }\n");
      for (const k of ["columns", "dateCols", "codes", "names"]) {
        expect(f).toContain(`if (Object.keys(${k}).length) form.set("${k}", JSON.stringify(${k}));`);
      }
    }
  });
});
