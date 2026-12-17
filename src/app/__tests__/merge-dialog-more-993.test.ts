import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #993 P5-3: the merge dialog's second screen retires. Show on schedule is the one way in; what
// the second screen held moves under More ▾ (plan #7167, approved #7168). These pin the wiring; the
// decisions are unit-tested in src/lib/__tests__/merge-dialog-more-993.test.ts.
const dialog = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
const history = readFileSync(join(__dirname, "../merge-history.tsx"), "utf8");
const body = (src: string, start: string, end: string) => {
  const i = src.indexOf(start);
  if (i < 0) throw new Error(`start marker not found: ${start}`);
  const j = src.indexOf(end, i);
  if (j < 0) throw new Error(`end marker not found after ${start}: ${JSON.stringify(end)}`);
  return src.slice(i, j);
};
// Card #1018 L1: the items are a list handed to MergeMoreMenu (a portaled menu), not a <details>.
const more = () => body(dialog, "const moreItems: MoreItem[] = [", "\n  ];\n");

describe("the second screen is gone", () => {
  it("no Compare here first, pick table, bulk picks, kind filter, Check again or Apply", () => {
    for (const t of ["Compare here first", "Check again", "Record that the file agrees", "Apply ${", "/api/schedule/merge/apply", "All kinds", "Set the shown rows to", "Show what the file will change", "Reload the schedule", "stage(review, \"stay\")"]) {
      expect(dialog).not.toContain(t);
    }
    for (const s of [/\bsetPicks\b/, /\bhardStale\b/, /\bclassFilter\b/, /\bsetApplied\b/, /\bsetDetail\b/, /\bapplyKey\b/, /\bscheduleChanged\b/, /async function apply\(/, /<table/]) {
      expect(dialog).not.toMatch(s);
    }
  });
  it("Show always closes the dialog (no stay form)", () => {
    expect(body(dialog, "async function stage(", "\n  }\n")).toMatch(/afterStage\([^\n]*, current, "close"\)/);
    expect(dialog).toMatch(/await stage\(rv\);/);
  });
  it("closing never reloads: an Undo is the page's (onUndone), and nothing else here changes the schedule", () => {
    expect(body(dialog, "const close = ", ";\n")).not.toMatch(/reload/);
  });
});

describe("More ▾", () => {
  it("opening it reads what its items need (moreMenuReads), once", () => {
    const t = body(dialog, "const openMore = ", "\n  };\n");
    expect(t).toMatch(/moreMenuReads\(\{/);
    expect(t).toMatch(/if \(need\.review\) void post\(\);/);
    expect(t).toMatch(/if \(need\.preview\) void previewMerged\(\);/);
    expect(dialog).toMatch(/<MergeMoreMenu className="ml-auto" items=\{moreItems\} onOpen=\{openMore\} onOpenChange=\{setMoreOpen\} \/>/);
    expect(dialog).not.toContain("<details ref={moreRef}");
  });
  it("Pairings… stays, with its count", () => {
    // Card #1018 L1: the mockup's "Pairings… · 14".
    expect(more()).toMatch(/data: "data-merge-pairings", label: <>Pairings…\{pairingsCount !== null && <small className="text-\[#64748b\]"> · \{pairingsCount\}<\/small>\}<\/>, onSelect: \(\) => setPairingsOpen\(true\) \}/);
  });
  it("Download the merged file: today's download, with the count once known; off until compared", () => {
    const m = more();
    expect(body(m, "data-merge-download", "\n    { key:")).toMatch(/onSelect: \(\) => void downloadMerged\(\) \}/);
    expect(m).toMatch(/downloading \? "Making the file…" : preview \? `Download the merged file \(\$\{changesWord\(preview\.total\)\}\)` : "Download the merged file"/);
    const btn = body(m, "data-merge-download", "title:");
    // Review #7192: while the file identity loads, a known file would download untracked (no Mark as saved).
    for (const t of ["!file", "!idReady", "notCompared", "downloading", "saving", "long"]) expect(btn).toContain(t);
    expect(body(dialog, "async function downloadMerged(", "\n  }\n")).toMatch(/if \(!file \|\| !idReady \|\| !range\.start \|\| !range\.end\) return;/);
  });
  it("the preview behind the count stays in the dialog: it never marks the schedule", () => {
    expect(body(dialog, "async function previewMerged(", "\n  }\n")).not.toMatch(/onPreview\?\.\(\{/);
  });
  it("Import history and Undo opens the shared history window, wired as the section was", () => {
    expect(more()).toMatch(/data: "data-merge-history-open", label: "Import history and Undo", onSelect: \(\) => setHistoryOpen\(true\) \}/);
    expect(dialog).toMatch(/<MergeHistoryDialog onClose=\{\(\) => setHistoryOpen\(false\)\} disabled=\{saving\} onBeforeUndo=\{invalidate\} onBusy=\{setSaving\}\n\s*onUndone=\{\(\) => \(onUndone \? onUndone\(\) : window\.location\.reload\(\)\)\} \/>/);
    expect(dialog).not.toContain("<MergeHistoryList");
    // The dialog's Escape waits while the history (or the Pairings list) is open over it.
    // Card #1018 L1: and while the More ▾ menu is open (Escape closes only the menu).
    expect(dialog).toContain("useEscape(() => { if (!pairingsOpen && !historyOpen && !moreOpen && !discOpen) close(); });");
  });
  it("the history window passes the host's busy, before-Undo and busy-callback to its list", () => {
    const d = body(history, "export function MergeHistoryDialog(", "\n}\n");
    expect(d).toMatch(/<MergeHistoryList onUndone=\{onUndone\} disabled=\{disabled\} onBeforeUndo=\{onBeforeUndo\} onBusy=\{onBusy\} \/>/);
  });
  it("Downloads not marked as saved: only when the file has some", () => {
    expect(dialog).toMatch(/const exportsLeft = review\?\.exports\?\.length \?\? 0;/);
    expect(more()).toMatch(/\.\.\.\(exportsLeft > 0 \? \[\{ key: "exports", data: "data-merge-exports-open" as const, extra: true, [^\n]*onSelect: \(\) => setPanel\("exports"\) \}\] : \[\]\)/);
    const p = body(dialog, 'panel === "exports" && (', "</div>\n            )}");
    expect(p).toMatch(/onClick=\{\(\) => void confirmSaved\(e\)\}>Mark as saved<\/button>/);
  });
  it("File details: read-only, from the review", () => {
    // Card #1018 L1: listed only after a compare (an extra item; the mockup doesn't draw it).
    expect(more()).toMatch(/\.\.\.\(review \? \[\{ key: "details", data: "data-merge-details-open" as const, extra: true, label: "File details", onSelect: \(\) => setPanel\("details"\) \}\] : \[\]\)/);
    expect(dialog).toContain("{panel !== null && review && (");
    const p = body(dialog, 'panel === "details" && (', "</div>\n            )}");
    expect(p).not.toMatch(/<button|<select|<input/);
    for (const t of ["review.layout", "listColumnsCompared", "listDiffs", "review.flags", "staffWithoutColumn", "staffOnlyInLists", "staffShown", "dedShown", "countDiffs", "rejectedEarlier"]) expect(p).toContain(t);
  });
  it("Save these columns as a layout stays, once, in More ▾", () => {
    expect(more()).toMatch(/\.\.\.\(askRows\.some\(\(r\) => r\.kind === "column"\) \? \[\{ [^\n]*disabled: busy \|\| Object\.keys\(columns\)\.length === 0, label: "Save these columns as a layout", onSelect: \(\) => void saveLayout\(\) \}\] : \[\]\)/);
    expect(dialog.match(/Save these columns as a layout/g)).toHaveLength(1);
  });
  it("a recorded download joins the list at once; a confirmation drops the review (compare again)", () => {
    expect(body(dialog, "async function downloadMerged(", "\n  }\n")).toMatch(/r\.headers\.get\("x-merge-export-id"\)[\s\S]*setReview\(/);
    const c = body(dialog, "async function confirmSaved(", "\n  }\n");
    expect(c).toMatch(/invalidate\(\);/); // closes the panel too (below)
  });
  it("any change of input closes an open panel with the review it was read from", () => {
    expect(body(dialog, "const invalidate = useCallback", "}, [dropPreview])")).toMatch(/setPanel\(null\);/);
  });
});

describe("review #7168 W4: an older stage server records no agreement", () => {
  it("the stage reply's agreed is checked; the schedule's note says so", () => {
    const s = body(dialog, "async function stage(", "\n  }\n");
    expect(s).toMatch(/\.\.\.\(o\.close && r\.ok && !agreedRecorded\(b\) \? \{ agreementUnrecorded: true \} : \{\}\)/);
  });
});
