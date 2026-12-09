import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import path from "node:path";
import { SpacingGroupField, spacingGroupSummary } from "../spacing-group-field";

// Card #854 (the owner): a marked shift picks its spacing group in Settings — Main, a group in use,
// or a new one — and the panel lists which shifts it is kept apart together with and which
// only keep the gap between groups.

const S = (id: string, code: string, spreadGroup: string | undefined, spreadOverMonth = true) => ({ id, code, spreadOverMonth, spreadGroup });
const SHIFTS = [S("orc", "ORC", "ORC only"), S("orl", "ORL", ""), S("call", "CALL", undefined), S("late", "LATE", "orc ONLY "), S("or", "OR", "Calls", false)];

describe("spacing group summary (card #854)", () => {
  it("lists the groups in use once each (first spelling), never Main, and ignores unmarked shifts", () => {
    expect(spacingGroupSummary("orl", SHIFTS).groups).toEqual(["ORC only"]);
  });
  it("names the shifts kept apart together, and the ones in other groups", () => {
    expect(spacingGroupSummary("orl", SHIFTS)).toMatchObject({ together: ["CALL"], apart: ["ORC", "LATE"] });
    expect(spacingGroupSummary("orc", SHIFTS)).toMatchObject({ together: ["LATE"], apart: ["ORL", "CALL"] });
  });
});

const html = (shiftId: string, mixGap = 3, shifts = SHIFTS) =>
  renderToStaticMarkup(createElement(SpacingGroupField, { shiftId, shifts, mixGap, disabled: false, onChange: () => {} }));

describe("the Spacing group field (card #854)", () => {
  it("offers Main, the groups in use and a new group, with the current one chosen", () => {
    const h = html("orc");
    expect(h).toContain(">Main</option>");
    expect(h).toContain(">ORC only</option>");
    expect(h).toContain("New group…");
    expect(h).toMatch(/<option value="orc only" selected="">ORC only<\/option>/);
  });
  it("says what it is kept apart with and how far from the other groups", () => {
    const h = html("orl", 3);
    expect(h).toContain("Kept apart together with: CALL");
    expect(h).toContain("Kept at least 3 days from: ORC, LATE");
  });
  it("with the gap off, says other groups don't count at all", () => {
    expect(html("orl", 0)).toContain("Not counted against: ORC, LATE");
  });
  it("alone in its group says so", () => {
    expect(html("orl", 3, [S("orl", "ORL", ""), S("orc", "ORC", "x")])).toContain("Kept apart from: nothing else (only other ORL)");
  });
});

describe("the shift panel uses it (card #854)", () => {
  const src = readFileSync(path.join(__dirname, "../settings-page.tsx"), "utf8");
  it("shows the field while Spread out is ticked and saves it as spreadGroup", () => {
    expect(src).toMatch(/editingShift\.spreadOverMonth && \(\s*<FieldRow label="Spacing group"[^]{0,700}<SpacingGroupField/);
    expect(src).toContain('updateField(editingShift.id, "spreadGroup", v)');
  });
  it("the tuning section has the gap between groups, and the page passes spreadGroup", () => {
    expect(src).toMatch(/key: "spreadMixGapDays"/);
    const page = readFileSync(path.join(__dirname, "../page.tsx"), "utf8");
    expect(page).toContain("spreadGroup: st.spreadGroup");
  });
});
