import { describe, expect, it } from "vitest";
import { isOverShare, loadUnits, raisesExcess, ShareLedger, tallyLoad, type LoadCalendar, type LoadShift } from "../fte-share";
import { addDays, sharesOf } from "../shift-balance";

// Card #1261: shares of a load by FTE. March 2027: the 1st is a Monday, Saturdays are 6, 13, 20, 27.
type Cells = Record<string, string>; // "person:date" → shift id
const cal = (holidays: string[] = []): LoadCalendar => ({ weekendStartDow: 6, isHoliday: (d) => holidays.includes(d) });
const daysOf = (from: string, n: number) => Array.from({ length: n }, (_, i) => addDays(from, i));

function shift(id: string, cells: Cells, opts: {
  weights: Record<string, number>; away?: string[]; required?: (date: string) => number;
  paired?: boolean; holidayPaired?: boolean; count?: number;
}): LoadShift {
  return {
    id, weekendPaired: opts.paired ?? false, holidayWeekendPaired: opts.holidayPaired ?? false, pairedWeekendCount: opts.count,
    cellAt: (p, d) => cells[`${p}:${d}`],
    shareOn: (d) => sharesOf(Object.entries(opts.weights).filter(([p]) => !opts.away?.includes(`${p}:${d}`)).map(([p, weight]) => ({ id: p, weight }))),
    requiredOn: opts.required ?? (() => 0),
  };
}

describe("shares of a load (card #1261)", () => {
  const weights = { full: 1, half: 0.5 };

  it("shares the month's demand by FTE, whatever has been placed so far", () => {
    const empty = tallyLoad({ shifts: [shift("a", {}, { weights, required: () => 1 })], staffIds: ["full", "half"], days: daysOf("2027-03-01", 6), cal: cal() });
    expect(empty.get("full")!.expected).toBeCloseTo(4);
    expect(empty.get("half")!.expected).toBeCloseTo(2);
    const some = tallyLoad({ shifts: [shift("a", { "half:2027-03-02": "a" }, { weights, required: () => 1 })], staffIds: ["full", "half"], days: daysOf("2027-03-01", 6), cal: cal() });
    expect(some.get("half")).toEqual({ got: 1, expected: expect.closeTo(2) });
  });

  it("owes nothing for the days a person is away, and counts cells beyond the requirement", () => {
    const cells = { "full:2027-03-01": "a", "half:2027-03-01": "a" };
    const t = tallyLoad({ shifts: [shift("a", cells, { weights, away: ["half:2027-03-02"], required: () => 1 })], staffIds: ["full", "half"], days: daysOf("2027-03-01", 2), cal: cal() });
    expect(t.get("half")!.expected).toBeCloseTo(2 / 3); // 2 cells on the 1st, none owed on the 2nd
    expect(t.get("full")!.expected).toBeCloseTo(4 / 3 + 1);
  });

  it("counts linked shifts as one load", () => {
    const cells = { "full:2027-03-01": "a", "full:2027-03-02": "b" };
    const t = tallyLoad({ shifts: [shift("a", cells, { weights }), shift("b", cells, { weights })], staffIds: ["full", "half"], days: daysOf("2027-03-01", 2), cal: cal() });
    expect(t.get("full")!.got).toBe(2);
    expect(t.get("half")!.expected).toBeCloseTo(2 / 3);
  });

  it("carries earlier months over in both directions", () => {
    const past = { "full:2027-02-01": "a", "full:2027-02-02": "a" }; // full took both; half was owed 2/3
    const s = shift("a", past, { weights, required: (d) => (d >= "2027-03-01" ? 1 : 0) });
    const t = tallyLoad({ shifts: [s], staffIds: ["full", "half"], days: daysOf("2027-02-01", 2), cal: cal() });
    tallyLoad({ shifts: [s], staffIds: ["full", "half"], days: daysOf("2027-03-01", 3), cal: cal(), into: t });
    // This month alone: full 2, half 1. Over last month: owed less now. Under last month: owed more.
    expect(t.get("full")!.expected - t.get("full")!.got).toBeCloseTo(2 - 2 / 3);
    expect(t.get("half")!.expected - t.get("half")!.got).toBeCloseTo(1 + 2 / 3);
  });

  it("counts a weekend worked as a pair as one or two, an attached holiday inside the one or as a third", () => {
    const cells = { "full:2027-03-06": "a", "full:2027-03-07": "a", "full:2027-03-08": "a", "half:2027-03-14": "a" };
    const units = (count: number, holidays: string[], who = "full", from = "2027-03-05") =>
      daysOf(from, 5).map((d) => loadUnits(shift("a", cells, { weights, paired: true, holidayPaired: true, count }), who, d, cal(holidays)));
    expect(units(1, ["2027-03-08"])).toEqual([0, 1, 0, 0, 0]);
    expect(units(2, ["2027-03-08"])).toEqual([0, 1, 1, 1, 0]);
    expect(units(1, [])).toEqual([0, 1, 0, 1, 0]); // an ordinary Monday is a shift of its own
    expect(units(1, [], "half", "2027-03-12")).toEqual([0, 0, 1, 0, 0]); // a lone second day is one shift
  });

  it("expects one unit for a paired weekend and its attached holiday, two or three when counted as two", () => {
    const expected = (count: number, holidays: string[]) => {
      const s = shift("a", {}, { weights: { full: 1 }, paired: true, holidayPaired: true, count, required: (d) => (d >= "2027-03-06" && d <= (holidays[0] ?? "2027-03-07") ? 1 : 0) });
      return tallyLoad({ shifts: [s], staffIds: ["full"], days: daysOf("2027-03-05", 5), cal: cal(holidays) }).get("full")!.expected;
    };
    expect([expected(1, []), expected(1, ["2027-03-08"]), expected(2, []), expected(2, ["2027-03-08"])]).toEqual([1, 1, 2, 3]);
  });

  it("is over the share from one whole shift on, and a change may not take anyone further over", () => {
    expect([isOverShare(0.99), isOverShare(1)]).toEqual([false, true]);
    expect(raisesExcess(0.2, 0.9)).toBe(false);
    expect(raisesExcess(0.2, 1.2)).toBe(true);
    expect(raisesExcess(1.2, 1.2)).toBe(false);
    expect(raisesExcess(2.2, 1.2)).toBe(false);
  });

  it("doesn't expect a weekend's second day again when its first day lies before the run", () => {
    const cells = { "full:2027-03-06": "a", "full:2027-03-07": "a" };
    const s = shift("a", cells, { weights: { full: 1 }, paired: true, required: (d) => (d === "2027-03-07" ? 1 : 0) });
    expect(tallyLoad({ shifts: [s], staffIds: ["full"], days: daysOf("2027-03-06", 2), cal: cal() }).get("full")).toEqual({ got: 1, expected: 1 });
  });

  // Card #1266: with extra requests set aside, a change in the ledger's earlier month settles that month again.
  it.each([["2027-03", false], ["2027-04", true]] as const)("keeps a run's balances equal to a fresh count after any change, and tells a change's effect beforehand (month %s, extra requests aside: %s)", (month, aside) => {
    const cells: Cells = { "full:2027-02-27": "a", "half:2027-02-28": "b" };
    const from = aside ? "2027-04-01" : "2027-03-01"; // without a requirement in March, requests can be more than the number due
    const load = [
      shift("a", cells, { weights, paired: true, holidayPaired: true, required: (d) => (d >= from && [0, 6].includes(new Date(d + "T12:00:00").getDay()) ? 1 : 0) }),
      shift("b", cells, { weights, away: ["half:2027-03-10"], required: (d) => (d >= from ? 1 : 0) }),
    ];
    const staffIds = ["full", "half"], c = cal(["2027-03-05", "2027-03-15"]);
    const fixed = daysOf("2027-02-20", 9), days = daysOf("2027-03-01", aside ? 38 : 21);
    const extra = aside ? { requested: (id: string, d: string) => (id + d).charCodeAt((id + d).length - 1) % 2 === 0, ownNumber: () => 0 } : undefined;
    const ledger = new ShareLedger({ shifts: load, staffIds, cal: c, fixed, days, month, extra });
    let n = 7, moved = 0;
    const next = (m: number) => Math.floor((n = (n * 48271) % 2147483647) / 65536) % m; // a fixed sequence (its low bits repeat, so the high ones)
    for (let i = 0; i < 300; i++) {
      const who = staffIds[next(2)], date = days[next(days.length)], to = [null, "a", "b", "other"][next(4)], was = ledger.setAside(who);
      const told = ledger.balanceWith(who, [[who, date, to]]);
      if (to) cells[`${who}:${date}`] = to; else delete cells[`${who}:${date}`];
      ledger.touch(date);
      const fresh = tallyLoad({ shifts: load, staffIds, cal: c, days: [...fixed, ...days] });
      const settled = new ShareLedger({ shifts: load, staffIds, cal: c, fixed: [...fixed, ...days.filter((d) => d < month)], days: days.filter((d) => d >= month), month, extra });
      for (const id of staffIds) {
        expect(ledger.setAside(id)).toBeCloseTo(settled.setAside(id), 8);
        expect(ledger.balance(id)).toBeCloseTo(fresh.get(id)!.got - fresh.get(id)!.expected - settled.setAside(id), 8);
      }
      expect(told).toBeCloseTo(ledger.balance(who), 8);
      if (ledger.setAside(who) !== was) moved++;
    }
    expect(moved > 0).toBe(aside);
  });

  it("follows a change in the month before into this month's weekend, and back (card #1301)", () => {
    // Saturday, July 31 belongs to July, Sunday, August 1 to August.
    const cells: Cells = { "full:2027-07-31": "w", "full:2027-08-01": "w" };
    const w = shift("w", cells, { weights, paired: true });
    const august = new ShareLedger({ shifts: [w], staffIds: ["full", "half"], cal: cal(), fixed: [], days: daysOf("2027-08-01", 7) });
    const paired = august.balance("full");
    expect(paired).toBeCloseTo(0); // the pair counts in July
    // Only July changes: Sunday stands alone and is August's.
    expect(august.balanceWith("full", [["full", "2027-07-31", null]])).toBeCloseTo(1 - 2 / 3);
    delete cells["full:2027-07-31"]; august.touch("2027-07-31");
    expect(august.balance("full")).toBeCloseTo(1 - 2 / 3);
    expect(august.balance("half")).toBeCloseTo(-1 / 3);
    cells["full:2027-07-31"] = "w"; august.touch("2027-07-31");
    expect(august.balance("full")).toBeCloseTo(paired);
  });

  it("sets aside the requested shifts above the number due, not the chosen dates and not other extra (card #1266)", () => {
    // Four February shifts for two equal people: two each were due.
    const after = (aGot: number, asked: boolean) => {
      const cells: Cells = Object.fromEntries([1, 2, 3, 4].map((d) => [`${d <= aGot ? "a" : "b"}:2027-02-0${d}`, "s"]));
      const l = new ShareLedger({
        shifts: [shift("s", cells, { weights: { a: 1, b: 1 } })], staffIds: ["a", "b"], cal: cal(), fixed: daysOf("2027-02-01", 5), days: daysOf("2027-03-01", 5), month: "2027-03",
        extra: { requested: (id) => asked && id === "a", ownNumber: () => 0 },
      });
      return [l.setAside("a"), l.balance("a")];
    };
    expect(after(4, true)).toEqual([2, 0]);
    expect(after(2, true)).toEqual([0, 0]);
    expect(after(4, false)).toEqual([0, 2]);
  });
});
