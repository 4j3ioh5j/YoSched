import { describe, it, expect } from "vitest";
import { isPastMonthInZone } from "../schedule-visibility";

// Card #611 slice 6b-1 (review #3634): whether a month is past is judged in the Settings time
// zone, not the clock of whatever computer builds the printout (the server for a merged file).
describe("isPastMonthInZone", () => {
  const now = new Date("2026-12-01T03:00:00Z"); // still November 30 in Chicago
  it("November is not past yet in Chicago, though it is in UTC", () => {
    expect(isPastMonthInZone(2026, 10, now, "America/Chicago")).toBe(false);
    expect(isPastMonthInZone(2026, 10, now, "UTC")).toBe(true);
  });
  it("October is past in both", () => {
    expect(isPastMonthInZone(2026, 9, now, "America/Chicago")).toBe(true);
  });
});
