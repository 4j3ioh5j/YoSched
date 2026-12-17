import { describe, it, expect } from "vitest";
import { listOpenOnLoad, listClosesOn } from "../approval-bar";

// Card #1026: the FC List stays open until closed. It survives the reload after a written decision
// (remembered per tab) and a month change; it closes when the orange bar goes away.
describe("listOpenOnLoad", () => {
  it("opens only with the List remembered, FC on and editing allowed", () => {
    expect(listOpenOnLoad({ listFlag: "true", fileChangesOn: true, canEdit: true })).toBe(true);
  });
  it("stays closed otherwise", () => {
    expect(listOpenOnLoad({ listFlag: "true", fileChangesOn: false, canEdit: true })).toBe(false);
    expect(listOpenOnLoad({ listFlag: null, fileChangesOn: true, canEdit: true })).toBe(false);
    expect(listOpenOnLoad({ listFlag: "false", fileChangesOn: true, canEdit: true })).toBe(false);
    expect(listOpenOnLoad({ listFlag: "", fileChangesOn: true, canEdit: true })).toBe(false);
    expect(listOpenOnLoad({ listFlag: "true", fileChangesOn: true, canEdit: false })).toBe(false);
  });
});

describe("listClosesOn", () => {
  it("closes when the bar leaves file mode", () => {
    expect(listClosesOn("file", null)).toBe(true);
    expect(listClosesOn("file", "requests")).toBe(true);
  });
  it("does not close otherwise (the first render's null → file keeps a restored List)", () => {
    expect(listClosesOn(null, "file")).toBe(false);
    expect(listClosesOn("file", "file")).toBe(false);
    expect(listClosesOn("requests", null)).toBe(false);
    expect(listClosesOn(null, null)).toBe(false);
    expect(listClosesOn("requests", "file")).toBe(false);
  });
});
