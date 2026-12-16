import { describe, it, expect } from "vitest";
import {
  MAX_RANGE_DAYS, chipMonths, clickChip, monthLabel, monthsAround, parseYmList, rangeDays, spanOf, spanRange, tooLong,
  wholeMonthsSpan, yearChoices, yearRange, type Span, type Ym,
} from "../merge-months";

// Card #993 P1: the merge dialog's "Months to compare". Six chips around today, the file's own
// months, a span that never hides a month (every month inside it has a chip), whole years, and the
// server's 366-day limit.

const ym = (year: number, month: number): Ym => ({ year, month });
const keys = (list: readonly Ym[]) => list.map((m) => `${m.year}-${String(m.month).padStart(2, "0")}`);
const span = (a: Ym, b: Ym): Span => ({ from: a, to: b });

describe("the six chips around today", () => {
  it("are last month to four months ahead (Nov 2026 … Apr 2027 on 2026-12-16), across the year end", () => {
    expect(keys(monthsAround("2026-12-16"))).toEqual(["2026-11", "2026-12", "2027-01", "2027-02", "2027-03", "2027-04"]);
  });
  it("in January, last month is the year before", () => {
    expect(keys(monthsAround("2027-01-01"))).toEqual(["2026-12", "2027-01", "2027-02", "2027-03", "2027-04", "2027-05"]);
  });
  it("a file month outside the six gets its own chip, in order, without duplicates", () => {
    const c = chipMonths("2026-12-16", [ym(2026, 8), ym(2027, 1), ym(2027, 1)], null);
    expect(keys(c)).toEqual(["2026-08", "2026-11", "2026-12", "2027-01", "2027-02", "2027-03", "2027-04"]);
  });
  it("every month inside the picked span has a chip, so the range never holds a month that is not shown (review #7008)", () => {
    // August (a file month) to December: September and October must be shown too.
    const c = chipMonths("2026-12-16", [ym(2026, 8)], span(ym(2026, 8), ym(2026, 12)));
    expect(keys(c)).toEqual(["2026-08", "2026-09", "2026-10", "2026-11", "2026-12", "2027-01", "2027-02", "2027-03", "2027-04"]);
  });
  it("labels read like the mockup", () => {
    expect(monthLabel(ym(2027, 1))).toBe("Jan 2027");
  });
});

describe("clicking a chip", () => {
  const jan = ym(2027, 1); const feb = ym(2027, 2); const mar = ym(2027, 3); const dec = ym(2026, 12);
  it("with nothing picked picks that month", () => {
    expect(clickChip(null, jan)).toEqual(span(jan, jan));
  });
  it("an unpicked chip extends the span to it, with every month between (no gaps)", () => {
    expect(clickChip(span(jan, jan), mar)).toEqual(span(jan, mar));
    expect(clickChip(span(feb, mar), dec)).toEqual(span(dec, mar));
  });
  it("a picked end chip shrinks the span from that end", () => {
    expect(clickChip(span(jan, mar), mar)).toEqual(span(jan, feb));
    expect(clickChip(span(jan, mar), jan)).toEqual(span(feb, mar));
  });
  it("the only picked chip, clicked again, leaves nothing picked", () => {
    expect(clickChip(span(jan, jan), jan)).toBeNull();
  });
  it("a picked inner chip picks that month alone", () => {
    expect(clickChip(span(dec, mar), jan)).toEqual(span(jan, jan));
  });
  it("across a year end", () => {
    expect(clickChip(span(ym(2026, 11), ym(2026, 11)), ym(2027, 2))).toEqual(span(ym(2026, 11), ym(2027, 2)));
  });
});

describe("the dates a choice sends", () => {
  it("a span runs from the first day of its first month to the last day of its last", () => {
    expect(spanRange(span(ym(2026, 12), ym(2027, 2)))).toEqual({ start: "2026-12-01", end: "2027-02-28" });
    expect(spanRange(span(ym(2028, 2), ym(2028, 2)))).toEqual({ start: "2028-02-01", end: "2028-02-29" });
    expect(spanRange(null)).toBeNull();
  });
  it("a whole year runs Jan 1 to Dec 31", () => {
    expect(yearRange(2027)).toEqual({ start: "2027-01-01", end: "2027-12-31" });
  });
  it("the span of a set of months is its first to its last", () => {
    expect(spanOf([ym(2027, 3), ym(2027, 1), ym(2027, 2)])).toEqual(span(ym(2027, 1), ym(2027, 3)));
    expect(spanOf([])).toBeNull();
  });
  it("a range of whole calendar months opens as chips; any other range does not", () => {
    expect(wholeMonthsSpan({ start: "2026-12-01", end: "2026-12-31" })).toEqual(span(ym(2026, 12), ym(2026, 12)));
    expect(wholeMonthsSpan({ start: "2027-01-01", end: "2027-02-28" })).toEqual(span(ym(2027, 1), ym(2027, 2)));
    expect(wholeMonthsSpan({ start: "2026-12-06", end: "2026-12-19" })).toBeNull();
    expect(wholeMonthsSpan({ start: "2026-12-01", end: "2026-12-30" })).toBeNull();
    expect(wholeMonthsSpan(null)).toBeNull();
  });
  it("counts days inclusively and refuses more than the server's 366", () => {
    expect(MAX_RANGE_DAYS).toBe(366);
    expect(rangeDays({ start: "2027-01-01", end: "2027-12-31" })).toBe(365);
    expect(tooLong({ start: "2028-01-01", end: "2028-12-31" })).toBe(false); // 366, a leap year
    expect(tooLong(spanRange(span(ym(2026, 8), ym(2027, 8)))!)).toBe(true);
  });
});

describe("the year menu", () => {
  it("offers two years back to one ahead, plus the file's years, newest first", () => {
    expect(yearChoices("2026-12-16", [])).toEqual([2027, 2026, 2025, 2024]);
    expect(yearChoices("2026-12-16", [ym(2021, 5), ym(2026, 1)])).toEqual([2027, 2026, 2025, 2024, 2021]);
  });
  it("always lists the year chosen, so the menu shows what Compare sends (card #1002)", () => {
    expect(yearChoices("2026-12-16", [], 2021)).toEqual([2027, 2026, 2025, 2024, 2021]);
    expect(yearChoices("2026-12-16", [ym(2021, 5)], 2021)).toEqual([2027, 2026, 2025, 2024, 2021]);
    expect(yearChoices("2026-12-16", [], 0)).toEqual([2027, 2026, 2025, 2024]);
  });
});

describe("the server's list of file months", () => {
  it("keeps only real months, once each, in order, and at most 120", () => {
    expect(parseYmList([{ year: 2027, month: 2 }, { year: 2027, month: 1 }, { year: 2027, month: 1 }])).toEqual([ym(2027, 1), ym(2027, 2)]);
    expect(parseYmList([{ year: 2027, month: 13 }, { year: 2027.5, month: 1 }, { year: "2027", month: 1 }, null, { year: 1800, month: 1 }])).toEqual([]);
    expect(parseYmList("nope")).toEqual([]);
    expect(parseYmList(undefined)).toEqual([]);
    expect(parseYmList(Array.from({ length: 500 }, (_, i) => ({ year: 2000 + Math.floor(i / 12), month: (i % 12) + 1 }))).length).toBe(120);
  });
});
