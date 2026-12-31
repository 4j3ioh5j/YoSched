import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AllocatedTime, FteSplitBar, draftProblem, type AllocatedPerson, type AllocatedShift } from "../staff/allocated-time";
import type { AllocationRow } from "@/lib/allocation";

// Card #1327: the first paint of "Allocated time" in the staff editor, and the staff list's bar.

const shift = (id: string, over: Partial<AllocatedShift> = {}): AllocatedShift => ({ id, code: id.toUpperCase(), name: id, color: "#123456", category: "work", isLeave: false, isOffShift: false, shareLimit: false, shareWithShiftId: null, distributeBy: null, sortOrder: 0, ...over });
const shifts = [shift("icu"), shift("card"), shift("al", { category: "leave", isLeave: true }), shift("orc", { shareLimit: true, distributeBy: "unallocated" })];
const ann: AllocatedPerson = { id: "s1", fte: 0.8, allocations: [] };
const bob: AllocatedPerson = { id: "s2", fte: 1, allocations: [{ shiftTypeId: "icu", percent: 50 }] };
const text = (html: string) => html.replace(/<!-- -->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const render = (rows: AllocationRow[], over: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(AllocatedTime, { person: ann, typeName: "Full time", rows, onChange: () => {}, shifts, roster: [ann, bob], canSeeWorked: true, ...over }));
const box = (html: string, label: string) => html.match(new RegExp(`<input[^>]*aria-label="${label}"[^>]*>`))![0];

describe("card #1327: Allocated time in the staff editor", () => {
  it("shows both percentages of a row, the totals, and this person's part of everybody's unallocated time", () => {
    const html = render([{ shiftTypeId: "icu", percent: 43 }]);
    expect(box(html, "ICU: % of their FTE")).toContain('value="43"');
    expect(box(html, "ICU: % of a 1.0 FTE")).toContain('value="34.4"');
    expect(text(html)).toContain("Total 0.80 FTE · allocated 0.34 · unallocated 0.46");
    // 0.456 of 0.456 + 0.5, and 0.8 of 1.8: from the edited rows, not the saved ones.
    expect(text(html)).toContain("47.7% of all auto-scheduled staff’s unallocated time (44.4% of their total FTE)");
  });
  it("offers only work shifts that can be allocated and are not listed yet", () => {
    expect([...render([{ shiftTypeId: "icu", percent: 43 }]).matchAll(/<option value="([^"]+)"/g)].map((m) => m[1])).toEqual(["card"]);
  });
  it("a row that does not count says why, can't be edited and takes nothing", () => {
    const html = render([{ shiftTypeId: "orc", percent: 20 }]);
    expect(box(html, "ORC: % of their FTE")).toMatch(/ disabled=/);
    expect(html).toContain("Not counted: this shift is distributed by unallocated FTE.");
    expect(text(html)).toContain("allocated 0.00 · unallocated 0.80");
  });
  it("says what must be fixed before Save", () => {
    expect(draftProblem([{ shiftTypeId: "card", percent: 0 }], shifts)).toBe("Enter a percentage for CARD, or remove it.");
    expect(render([{ shiftTypeId: "icu", percent: 60 }, { shiftTypeId: "card", percent: 44 }])).toContain("These add up to 104% of their FTE. The most is 100%.");
    expect(draftProblem([{ shiftTypeId: "icu", percent: 60 }, { shiftTypeId: "card", percent: 40 }], shifts)).toBeNull();
  });
  it("a type with no FTE has nothing to allocate, and the history box needs the schedule permission", () => {
    const none = render([], { person: { ...ann, fte: null }, typeName: "Fee Basis" });
    expect(text(none)).toContain("Fee Basis staff have no FTE, so there is nothing to allocate.");
    expect(none).not.toContain("<table");
    expect(render([])).toContain("Show what they actually worked");
    expect(render([], { canSeeWorked: false })).not.toContain("Show what they actually worked");
  });
  it("the staff list's bar names each part", () => {
    expect(renderToStaticMarkup(createElement(FteSplitBar, { person: bob, shifts }))).toContain('title="50% ICU · 50% unallocated"');
    expect(text(renderToStaticMarkup(createElement(FteSplitBar, { person: { ...bob, fte: null }, shifts })))).toContain("—");
  });
});
