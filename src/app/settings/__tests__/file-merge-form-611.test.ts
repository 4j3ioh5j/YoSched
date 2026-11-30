import { describe, it, expect } from "vitest";
import { MERGE_SETTINGS_DEFAULTS, parseMergeSettings, type MergeSettings } from "@/lib/merge-settings";
import { toDraft, fromDraft, aliasesFromText } from "../file-merge-form";

// Card #611 slice 3: the Settings form edits header lists as text (one per line) and optional
// values as blanks; what it sends is always a whole settings set the server accepts.

describe("the File merge form", () => {
  it("the defaults round-trip, and the server accepts what the form sends", () => {
    expect(fromDraft(toDraft(MERGE_SETTINGS_DEFAULTS))).toEqual(MERGE_SETTINGS_DEFAULTS);
    expect(parseMergeSettings(fromDraft(toDraft(MERGE_SETTINGS_DEFAULTS))).ok).toBe(true);
  });
  it("a full set round-trips", () => {
    const s: MergeSettings = {
      ...MERGE_SETTINGS_DEFAULTS,
      dateHeaders: ["DATE", "Day of month"],
      dayHeaders: ["DOW"],
      dateFormats: ["DD/MM", "MM-DD"],
      sheetNamePattern: "{MONTH} {YYYY}",
      extraPermission: "schedule:auto",
      rangeRule: "days",
      rangeDays: 14,
    };
    expect(fromDraft(toDraft(s))).toEqual(s);
  });
  it("one header per line; blank lines and spaces are dropped", () => {
    const d = { ...toDraft(MERGE_SETTINGS_DEFAULTS), dateHeaders: "  DATE \n\n Datum\r\n" };
    expect(fromDraft(d).dateHeaders).toEqual(["DATE", "Datum"]);
  });
  it("a blank sheet pattern or who-may-merge means none", () => {
    const d = { ...toDraft(MERGE_SETTINGS_DEFAULTS), sheetNamePattern: "   ", extraPermission: "" };
    expect(fromDraft(d)).toMatchObject({ sheetNamePattern: null, extraPermission: null });
  });
  it("numbers typed as text become numbers; a non-number is sent as is for the server to refuse", () => {
    const d = { ...toDraft(MERGE_SETTINGS_DEFAULTS), rangeDays: " 21 ", maxRows: "lots" };
    const s = fromDraft(d);
    expect(s.rangeDays).toBe(21);
    expect(parseMergeSettings(s).ok).toBe(false);
  });
  it("other names: one per line, blanks dropped", () => {
    expect(aliasesFromText(" Dr Baker \n\nAnnie\n")).toEqual(["Dr Baker", "Annie"]);
  });
});
