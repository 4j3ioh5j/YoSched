import { describe, it, expect } from "vitest";
import { answersChanged, discFooter, showAction, replyRowsLeft } from "@/lib/merge-discrepancies";
import { reconcileQ, reconcileRows } from "@/lib/merge-reconcile";
import { MERGE_SKIP } from "@/lib/merge-skip";

// Card #1018 L2b (mockup M1b rev 4, approved): the Discrepancies window's decisions.
const none = { codes: {}, names: {}, columns: {}, dateCols: {} };
const kept = (o: Partial<Parameters<typeof reconcileQ>[0]> = {}) => ({ unknownCodes: [], unknownNames: [], unmatched: [], headers: [], ...o });

describe("answersChanged (Save invalidates the review only when the draft differs)", () => {
  it("same answers in another key order are unchanged", () => {
    const a = { codes: { A: "1", B: "2" }, names: {}, columns: { H: { kind: "ded", shiftTypeId: "s" } }, dateCols: { Jan: 2 } };
    const b = { codes: { B: "2", A: "1" }, names: {}, columns: { H: { shiftTypeId: "s", kind: "ded" } }, dateCols: { Jan: 2 } };
    expect(answersChanged(a, b)).toBe(false);
  });
  it("a changed, added or removed answer in any of the four maps is a change", () => {
    expect(answersChanged(none, { ...none, codes: { A: "1" } })).toBe(true);
    expect(answersChanged({ ...none, names: { X: "p" } }, none)).toBe(true);
    expect(answersChanged({ ...none, names: { X: "p" } }, { ...none, names: { X: MERGE_SKIP } })).toBe(true);
    expect(answersChanged({ ...none, columns: { H: { kind: "ignore" } } }, { ...none, columns: { H: { kind: "ded", shiftTypeId: "s" } } })).toBe(true);
    expect(answersChanged({ ...none, dateCols: { Jan: 1 } }, { ...none, dateCols: { Jan: 2 } })).toBe(true);
  });
});

describe("discFooter (Save gray until every row is answered)", () => {
  const q = reconcileQ(kept({ unknownCodes: [{ text: "CALL*", normalized: "CALL*" }], unknownNames: [{ text: "R.Mc", normalized: "R.MC" }] }));
  it("N left to answer, Save off", () => {
    expect(discFooter(reconcileRows(q, none))).toEqual({ saveOff: true, text: "2 left to answer" });
    expect(discFooter(reconcileRows(q, { ...none, codes: { "CALL*": "s" } }))).toEqual({ saveOff: true, text: "1 left to answer" });
  });
  it("all answered (Don't import counts): Save on, no text", () => {
    expect(discFooter(reconcileRows(q, { ...none, codes: { "CALL*": MERGE_SKIP }, names: { "R.MC": "p" } }))).toEqual({ saveOff: false, text: "" });
  });
  it("two columns on one target: Save off with the clash sentence", () => {
    const qc = reconcileQ(kept({ unmatched: [{ sheet: "Jan", col: 1, header: "A", reason: "unknown" }, { sheet: "Jan", col: 2, header: "B", reason: "unknown" }] }));
    const t = { kind: "ded", shiftTypeId: "s" };
    const f = discFooter(reconcileRows(qc, { ...none, columns: { A: t, B: t } }));
    expect(f.saveOff).toBe(true);
    expect(f.text).toBe("Two columns are paired with the same thing (marked above).");
  });
});

describe("showAction (review #7279 W1: questions belong to the current inputs)", () => {
  it("questions left on the shown review open the window without a request", () => {
    expect(showAction({ left: 2, reviewCurrent: true })).toBe("open");
  });
  it("questions left from an older compare (months changed after Cancel): compare first", () => {
    expect(showAction({ left: 2, reviewCurrent: false })).toBe("compare");
  });
  it("nothing left: compare (and stage)", () => {
    expect(showAction({ left: 0, reviewCurrent: true })).toBe("compare");
    expect(showAction({ left: 0, reviewCurrent: false })).toBe("compare");
  });
});

describe("replyRowsLeft (after Show compares, the reply's own questions decide)", () => {
  it("counts the reply's questions against the answers that request sent", () => {
    const k = kept({ unknownCodes: [{ text: "Vac", normalized: "VAC" }], headers: [{ sheet: "Jan", dateCols: [0, 1] }] });
    expect(replyRowsLeft(k, none)).toBe(2);
    expect(replyRowsLeft(k, { ...none, codes: { VAC: "s" }, dateCols: { Jan: 1 } })).toBe(0);
  });
  it("a shift only in the previous range is not asked on the new range's reply", () => {
    expect(replyRowsLeft(kept(), { ...none, codes: {} })).toBe(0);
  });
});

describe('a "#" column is asked like any unknown column (the owner 12-16: no auto-skip)', () => {
  it("is a column row, unanswered until chosen", () => {
    const q = reconcileQ(kept({ unmatched: [{ sheet: "Jan", col: 0, header: "#", reason: "unknown" }] }));
    const rows = reconcileRows(q, none);
    expect(rows).toEqual([expect.objectContaining({ kind: "column", key: "#", answered: false })]);
    expect(reconcileRows(q, { ...none, columns: { "#": { kind: "ignore" } } })[0].answered).toBe(true);
  });
});
