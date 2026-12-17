import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stampNote } from "@/lib/merge-stamp-note";

// Card #1030 S3: the import dialog says what a workbook's YoSched stamp did (plan E): one note under the
// review (data-merge-stamp), the File details text, and the Mark as saved list's wording for a stamped
// export whose automatic confirmation was undone. No new modal, no key handling.

const dialog = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
const Z = "UTC";
const confirmed = { state: "confirmed", exportId: "x1", exportedAt: "2027-01-03T14:05:00.000Z", runId: "r1", agreed: 12, skipped: 0 };

describe("stampNote (the four texts)", () => {
  it("confirmed: names the export's time and the counts, and points at Undo", () => {
    expect(stampNote(confirmed, null, Z)?.text).toBe("This file is YoSched's export of Jan 3, 14:05 UTC. Importing it marked that export as saved (12 values agreed). It is listed under More ▾ › Import history and Undo.");
    expect(stampNote({ ...confirmed, agreed: 1, skipped: 2 }, null, Z)?.text).toContain("(1 value agreed, 2 left as they were)");
  });
  it("unknown, other-file, unreadable: compared as before", () => {
    expect(stampNote({ state: "unknown", keptDays: 30 }, null, Z)?.text).toBe("This file carries a YoSched export stamp YoSched no longer has (exports are kept 30 days). It is compared as before.");
    expect(stampNote({ state: "unknown" }, null, Z)?.text).toBe("This file carries a YoSched export stamp YoSched no longer has. It is compared as before.");
    expect(stampNote({ state: "other-file", fileLabel: "Dept roster" }, null, Z)?.text).toBe("This file's stamp belongs to an export of Dept roster. It is compared as before, without it.");
    expect(stampNote({ state: "unreadable" }, null, Z)?.text).toBe("This file's YoSched stamp could not be read. It is compared as before.");
  });
  it("already, manual, none, or a reply it does not know: no note", () => {
    for (const s of [null, undefined, "x", { state: "already", exportId: "x1", exportedAt: "2027-01-03T14:05:00.000Z" }, { state: "manual" }, { state: "later-kind" }, { state: "confirmed" }]) {
      expect(stampNote(s, null, Z)).toBeNull();
    }
  });
  it("comparing the same upload again ('already') keeps the note of the review that confirmed it, for that export only", () => {
    const first = stampNote(confirmed, null, Z)!;
    expect(first.kept).toEqual({ exportId: "x1", text: first.text });
    expect(stampNote({ state: "already", exportId: "x1", exportedAt: confirmed.exportedAt }, first.kept, Z)?.text).toBe(first.text);
    expect(stampNote({ state: "already", exportId: "x2", exportedAt: confirmed.exportedAt }, first.kept, Z)).toBeNull();
    // Any other answer drops it: after an Undo the next review says "manual", and a later hand
    // Mark as saved ("already" again) must not bring the old automatic note back.
    expect(stampNote({ state: "unreadable" }, first.kept, Z)?.kept).toBeNull();
    expect(stampNote({ state: "manual" }, first.kept, Z)?.kept ?? null).toBeNull();
    expect(stampNote(null, first.kept, Z)?.kept ?? null).toBeNull();
  });
  it("its texts say import and export, never upload or download (card #1030 S1)", () => {
    const all = [stampNote(confirmed, null, Z), stampNote({ state: "unknown", keptDays: 3 }, null, Z), stampNote({ state: "other-file", fileLabel: "F" }, null, Z), stampNote({ state: "unreadable" }, null, Z)].map((n) => n!.text).join(" ");
    expect(all).not.toMatch(/upload|download/i);
  });
});

describe("the dialog", () => {
  it("shows the note under the review, from the review's stamp and the kept note", () => {
    expect(dialog).toContain("const stampLine = review ? stampNote(review.stamp, stampKept, zone)?.text ?? null : null;");
    expect(dialog).toContain('{stampLine && <p data-merge-stamp className="text-[12px] text-[#94a3b8]">{stampLine}</p>}');
    expect(dialog).toContain("setStampKept((k) => stampNote(rv.stamp, k, zone)?.kept ?? null);");
  });
  it("a new file drops the kept note; so does any review that is not 'already' for its export (an Undo's next review says 'manual')", () => {
    expect(dialog).toMatch(/function pickFile\([^]*?setStampKept\(null\);[^]*?\n  \}/);
    // An Undo first drops the shown review (onBeforeUndo = invalidate): no note until the next review.
    expect(dialog).toContain("onBeforeUndo={invalidate}");
  });
  it("File details says what the stamp does", () => {
    expect(dialog).not.toContain("Exporting does not record that the file was replaced");
    expect(dialog).toMatch(/An Excel export carries a YoSched stamp: importing the saved file later marks that export as saved\s+by itself\. CSV exports and older ones still need Mark as saved\./);
  });
  it("Exports not marked as saved: a stamped one counts its recorded cells, not 'changed' ones", () => {
    expect(dialog).toContain('{e.stamped ? `${e.cells} cell${e.cells === 1 ? "" : "s"} recorded (Excel; marking it as saved was undone)` : `${e.cells} changed cell${e.cells === 1 ? "" : "s"}`}');
    expect(dialog).toContain('Its ${e.cells} ${e.stamped ? "recorded" : "changed"} ${e.cells === 1 ? "cell becomes the agreed value" : "cells become the agreed values"}.');
  });
});
