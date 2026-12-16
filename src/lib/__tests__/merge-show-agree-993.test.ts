import { describe, it, expect } from "vitest";
import { agreementAtShow } from "../merge-show-agree";

// Card #993 P5-1: "Show on schedule" records the cells where the file and YoSched already hold the
// same value as the file's agreed values (Apply did this; Apply retires in P5-3). Only cells whose
// stored agreed value would change, or that still carry a rejection to clear (review #7168 W1).

const d = (s: string) => new Date(`${s}T00:00:00Z`);

describe("agreementAtShow", () => {
  it("records a cell with no agreed value yet, and one whose agreed value differs", () => {
    const out = agreementAtShow(
      [{ staffId: "a", date: "2027-01-03", shiftTypeId: "call" }, { staffId: "b", date: "2027-01-04", shiftTypeId: null }],
      [{ staffId: "b", date: d("2027-01-04"), value: "or" }],
      [],
    );
    expect(out).toEqual([
      { staffId: "a", date: "2027-01-03", value: "call" },
      { staffId: "b", date: "2027-01-04", value: null },
    ]);
  });

  it("leaves out a cell whose agreed value is already the same (a re-Show writes nothing)", () => {
    expect(agreementAtShow(
      [{ staffId: "a", date: "2027-01-03", shiftTypeId: "call" }, { staffId: "b", date: "2027-01-04", shiftTypeId: null }],
      [{ staffId: "a", date: d("2027-01-03"), value: "call" }, { staffId: "b", date: d("2027-01-04"), value: null }],
      [],
    )).toEqual([]);
  });

  it("W1: keeps a cell with the same agreed value when a rejection there is still active", () => {
    expect(agreementAtShow(
      [{ staffId: "a", date: "2027-01-03", shiftTypeId: "call" }],
      [{ staffId: "a", date: d("2027-01-03"), value: "call" }],
      [{ staffId: "a", date: d("2027-01-03") }],
    )).toEqual([{ staffId: "a", date: "2027-01-03", value: "call" }]);
  });

  it("matches on person AND day: another person's or day's agreed value does not count", () => {
    expect(agreementAtShow(
      [{ staffId: "a", date: "2027-01-03", shiftTypeId: "call" }],
      [{ staffId: "b", date: d("2027-01-03"), value: "call" }, { staffId: "a", date: d("2027-01-04"), value: "call" }],
      [{ staffId: "b", date: d("2027-01-03") }],
    )).toEqual([{ staffId: "a", date: "2027-01-03", value: "call" }]);
  });

  it("nothing equal: nothing to record", () => {
    expect(agreementAtShow([], [{ staffId: "a", date: d("2027-01-03"), value: "x" }], [{ staffId: "a", date: d("2027-01-03") }])).toEqual([]);
  });
});
