import { describe, it, expect } from "vitest";
import { afterStage, makeStageKeys, mayLeave, mayStage, mustAnswer, needText, needsAnswer, parseFirst, type Answers } from "../merge-show-now";

// Card #993 P3a: "Show on schedule" compares and shows the changes in one go. It stops for the
// questions the file asks, unless they may be left out; a stage reply is acted on only while it
// is the newest, and a retry after a lost reply reuses its stage key (review #7064).

const none: Answers = { codes: {}, names: {}, dateCols: {} };
const rv = (over: Record<string, unknown> = {}) => ({ compared: true, headers: [{ sheet: "Dec", dateCols: [0] }], unmatched: [], unknownCodes: [], unknownNames: [], ...over });

describe("needsAnswer", () => {
  it("a review that asks nothing may be shown at once", () => {
    const n = needsAnswer(rv(), none);
    expect(mustAnswer(n)).toBe(false);
    expect(mayLeave(n)).toBe(0);
    expect(mayStage(n, false)).toBe(true);
  });
  it("an older server's review (no codes, names or compared) asks nothing", () => {
    expect(mayStage(needsAnswer({ headers: [], unmatched: [] }, none), false)).toBe(true);
  });
  it("a sheet with two date columns must be answered; a valid choice answers it (review #7064: the headers keep both)", () => {
    const two = rv({ headers: [{ sheet: "Dec", dateCols: [0, 3] }, { sheet: "Jan", dateCols: [0] }] });
    expect(needsAnswer(two, none).dateColumns).toBe(1);
    expect(mayStage(needsAnswer(two, none), true)).toBe(false); // never left out
    expect(needsAnswer(two, { ...none, dateCols: { Dec: 3 } }).dateColumns).toBe(0);
    expect(mayStage(needsAnswer(two, { ...none, dateCols: { Dec: 3 } }), false)).toBe(true);
    // A choice that is not one of the sheet's date columns (or another sheet's) does not answer it.
    expect(needsAnswer(two, { ...none, dateCols: { Dec: 5 } }).dateColumns).toBe(1);
    expect(needsAnswer(two, { ...none, dateCols: { Jan: 0 } }).dateColumns).toBe(1);
  });
  it("nothing compared must be answered and is never left out", () => {
    const n = needsAnswer(rv({ compared: false }), none);
    expect(n.nothingCompared).toBe(true);
    expect(mayStage(n, true)).toBe(false);
  });
  it("an unread code or name is answered by a choice; else it may be left out", () => {
    const r = rv({ unknownCodes: [{ normalized: "zz" }, { normalized: "qq" }], unknownNames: [{ normalized: "dr who" }] });
    const n = needsAnswer(r, none);
    expect([n.codes, n.names]).toEqual([2, 1]);
    expect(mustAnswer(n)).toBe(false);
    expect(mayStage(n, false)).toBe(false);
    expect(mayStage(n, true)).toBe(true);
    const answered = needsAnswer(r, { ...none, codes: { zz: "or", qq: "call" }, names: { "dr who": "s1" } });
    expect(mayLeave(answered)).toBe(0);
    expect(mayStage(answered, false)).toBe(true);
    // An answer for something else answers nothing.
    expect(needsAnswer(r, { ...none, codes: { other: "or" } }).codes).toBe(2);
  });
  it("unmatched columns count once per header (one column on many sheets) and may be left out", () => {
    const n = needsAnswer(rv({ unmatched: [{ header: "Notes" }, { header: "Notes" }, { header: "Dr Q" }] }), none);
    expect(n.columns).toBe(2);
    expect(mayStage(n, false)).toBe(false);
    expect(mayStage(n, true)).toBe(true);
  });
});

describe("needText", () => {
  it("says what must be answered first, else what may be left out", () => {
    expect(needText(needsAnswer(rv({ headers: [{ sheet: "Dec", dateCols: [0, 3] }] }), none))).toMatch(/date column/);
    expect(needText(needsAnswer(rv({ compared: false }), none))).toMatch(/Nothing was compared/);
    const t = needText(needsAnswer(rv({ unmatched: [{ header: "N" }], unknownCodes: [{ normalized: "zz" }], unknownNames: [{ normalized: "a" }, { normalized: "b" }] }), none));
    expect(t).toContain("1 column, 1 code and 2 names");
    expect(t).toMatch(/without them/);
  });
});

describe("parseFirst", () => {
  it("takes a date and a person, else nothing (an older server sends none)", () => {
    expect(parseFirst({ date: "2027-01-04", staffId: "s1" })).toEqual({ date: "2027-01-04", staffId: "s1" });
    for (const bad of [undefined, null, "x", {}, { date: "2027-1-4", staffId: "s1" }, { date: "2027-01-04" }, { date: "2027-01-04", staffId: "" }, { date: "2027-01-04", staffId: 3 }]) {
      expect(parseFirst(bad)).toBeNull();
    }
  });
});

describe("afterStage", () => {
  const ok = { kind: "ok" as const, body: { first: { date: "2027-01-04", staffId: "s1" } } };
  it("the newest ok reply: refresh, jump to the first change, spend the key, and close when asked", () => {
    expect(afterStage(ok, true, "close")).toEqual({ refresh: true, first: { date: "2027-01-04", staffId: "s1" }, close: true, spendKey: true, invalidate: false });
    expect(afterStage(ok, true, "stay")).toMatchObject({ refresh: true, close: false, spendKey: true });
  });
  it("review #7064: a stale ok reply still refreshes (the changes are stored) but never jumps, closes or touches the key", () => {
    expect(afterStage(ok, false, "close")).toEqual({ refresh: true, first: null, close: false, spendKey: false, invalidate: false });
  });
  it("a refusal keeps the dialog open and the key (nothing was stored); a current 409 compares again", () => {
    expect(afterStage({ kind: "refused", status: 409 }, true, "close")).toEqual({ refresh: false, first: null, close: false, spendKey: false, invalidate: true });
    expect(afterStage({ kind: "refused", status: 400 }, true, "close")).toEqual({ refresh: false, first: null, close: false, spendKey: false, invalidate: false });
    expect(afterStage({ kind: "refused", status: 409 }, false, "close")).toMatchObject({ invalidate: false });
  });
  it("a lost reply keeps the key, so Show again replays the same stored changes", () => {
    expect(afterStage({ kind: "lost" }, true, "close")).toEqual({ refresh: false, first: null, close: false, spendKey: false, invalidate: false });
  });
});

describe("makeStageKeys (review #7064: the retry key outlives a compare)", () => {
  const ids = () => { let n = 0; return () => `k${++n}`; };
  it("a lost reply, a compare again, then Show again: the same key", () => {
    const k = makeStageKeys(ids());
    const first = k.take();
    const lost = afterStage({ kind: "lost" }, true, "close");
    if (lost.spendKey) k.reset();
    expect(k.take()).toBe(first);
  });
  it("a received ok reply spends the key: the next Show is a new request", () => {
    const k = makeStageKeys(ids());
    const first = k.take();
    if (afterStage({ kind: "ok", body: {} }, true, "stay").spendKey) k.reset();
    expect(k.take()).not.toBe(first);
  });
  it("a change of input is a new key", () => {
    const k = makeStageKeys(ids());
    const first = k.take();
    k.reset();
    expect(k.take()).not.toBe(first);
  });
});
