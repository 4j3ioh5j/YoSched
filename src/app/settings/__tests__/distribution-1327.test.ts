import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DistributeByField, DistributionRulesBox, SharesTable } from "../distribution-fields";
import { alsoChanged, answerPatches, applyPatches, loadChoice, mergeFollowed, restoreFollowed, ruleState, shiftBody, type DistributionShift, type ShiftAnswer } from "../distribution-form";

// Card #1327: "Distribute by" on a shift and the distribution rules, in Settings.

const S = (id: string, over: Partial<DistributionShift> = {}): DistributionShift => ({ id, code: id.toUpperCase(), sortOrder: 0, shareLimit: true, distributeBy: "total", shareWithShiftId: null, shareAllDays: true, sharePreferredFirst: true, shareFewDaysFirst: true, shareExtraRequestsTie: true, ...over });
const edit = (list: DistributionShift[], id: string, over: Partial<DistributionShift>) => list.map((s) => (s.id === id ? { ...s, ...over } : s));
const text = (html: string) => html.replace(/<!-- -->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const field = (id: string, saved: DistributionShift[], form = saved, department: "total" | "head" = "total") =>
  renderToStaticMarkup(createElement(DistributeByField, { shiftId: id, saved, form, department, disabled: false, onChange: () => {} }));
const chosen = (html: string) => html.match(/<option value="(\w+)" selected=""/)?.[1];

describe("Distribute by", () => {
  it("shows the shift's own way, the department's when it has none, or no monthly share", () => {
    const list = [S("orc", { distributeBy: "unallocated" }), S("orl", { distributeBy: null }), S("late", { shareLimit: false })];
    expect(chosen(field("orc", list))).toBe("unallocated");
    expect(chosen(field("orl", list))).toBe("total");
    expect(chosen(field("orl", list, list, "head"))).toBe("head");
    expect(chosen(field("late", list))).toBe("none");
  });
  it("a linked shift with no share of its own says what it is counted with, and how", () => {
    const list = [S("orc", { distributeBy: "unallocated", shareWithShiftId: "call" }), S("call", { shareLimit: false })];
    expect(chosen(field("call", list))).toBe("none");
    expect(text(field("call", list))).toContain("Counted together with ORC, distributed by: Unallocated FTE");
  });
  it("says when saving changes a linked shift too, for a new choice and for a new link", () => {
    const list = [S("orc", { shareWithShiftId: "call" }), S("call"), S("orl", { distributeBy: "head" })];
    expect(field("orc", list)).not.toContain("Saving also changes");
    expect(text(field("orc", list, edit(list, "orc", { distributeBy: "unallocated" })))).toContain("Saving also changes CALL to: Unallocated FTE");
    expect(alsoChanged("orc", list, edit(list, "orc", { shareWithShiftId: "orl" }), "total")).toEqual(["ORL"]);
    // Turned on with the way it had stored: that is the choice, not the way of the load it joins.
    const off = edit(list, "orc", { shareLimit: false, shareWithShiftId: null });
    expect(loadChoice("orc", off, edit(off, "orc", { shareLimit: true, shareWithShiftId: "orl" }), "total")).toBe("total");
  });
});

describe("what a save sends", () => {
  it("never the four rules, and what decides a load only when it was changed here", () => {
    const orc = S("orc");
    expect(shiftBody({ ...orc, code: "NEW" }, orc)).toEqual({ id: "orc", code: "NEW", sortOrder: 0 });
    expect(shiftBody({ ...orc, distributeBy: "head" }, orc)).toMatchObject({ distributeBy: "head" });
    const off = S("orc", { shareLimit: false });
    expect(shiftBody(orc, off)).toMatchObject({ shareLimit: true, distributeBy: "total" });
    const undo = shiftBody({ ...off, distributeBy: null }, orc);
    expect(undo).toMatchObject({ shareLimit: false });
    expect(undo).not.toHaveProperty("distributeBy"); // a shift with no share must not decide for its load
  });
});

describe("the answer and Undo", () => {
  it("the answer changes the shift and the ones that followed it, and leaves the rest", () => {
    const list = [S("orc"), S("call"), S("orl")];
    const next = applyPatches(list, answerPatches("orc", { id: "orc", code: "ORC", distributeBy: "head", shareAllDays: false, defaultHours: 9 }, [{ id: "call", distributeBy: "head", was: "total" }]));
    expect(next).toEqual([S("orc", { distributeBy: "head", shareAllDays: false }), S("call", { distributeBy: "head" }), S("orl")]);
  });
  it("two saves of one edit keep what each shift was before the first", () => {
    expect(mergeFollowed([{ id: "b", distributeBy: "head", was: "total" }], [{ id: "b", distributeBy: "unallocated", was: "head" }, { id: "c", distributeBy: "unallocated", was: null }]))
      .toEqual([{ id: "b", distributeBy: "unallocated", was: "total" }, { id: "c", distributeBy: "unallocated", was: null }]);
  });
  it("Undo puts back a shift that did not go back by itself, never one with no share, and names one it could not", async () => {
    const saved = [S("orc"), S("call"), S("orl"), S("late", { shareLimit: false })];
    const followed = [{ id: "call", distributeBy: "head", was: "total" }, { id: "orl", distributeBy: "head", was: "unallocated" }, { id: "late", distributeBy: "head", was: null }];
    const sent: unknown[] = [];
    let list = saved;
    const put = async (body: { id: string; distributeBy: string | null }): Promise<ShiftAnswer> => { sent.push(body); return { ...body, followed: [] }; };
    await restoreFollowed(followed, [{ id: "call", distributeBy: "total", was: "head" }], saved, put, (p) => { list = applyPatches(list, p); });
    expect(sent).toEqual([{ id: "orl", distributeBy: "unallocated" }]);
    expect(list.find((s) => s.id === "orl")!.distributeBy).toBe("unallocated");
    await expect(restoreFollowed(followed, [], saved, async () => { throw new Error("Refused."); }, () => {})).rejects.toThrow("Undone, but not how CALL is distributed: Refused.");
  });
});

describe("each person's share", () => {
  const people = [{ id: "1", initials: "LM", fte: 1, unallocated: 0.67, share: { unallocated: 0.065, total: 0.083, head: 0.05 } }, { id: "2", initials: "FB", fte: 0, unallocated: 0, share: { unallocated: 0.1, total: 0.1, head: 0.05 } }];
  const table = (now: "total" | null, next: "unallocated" | "total") => text(renderToStaticMarkup(createElement(SharesTable, { people, now, next })));
  it("one column as saved, two when the form has another choice", () => {
    expect(table("total", "total")).toContain("Share Total FTE LM 1.00 0.67 8.3% FB — — 10.0%");
    expect(table("total", "unallocated")).toContain("Now Total FTE After saving Unallocated FTE LM 1.00 0.67 8.3% 6.5%");
    expect(table(null, "unallocated")).toContain("After saving Unallocated FTE LM 1.00 0.67 6.5%");
  });
});

describe("the distribution rules", () => {
  const box = (saved: DistributionShift[]) => renderToStaticMarkup(createElement(DistributionRulesBox, { saved, canEdit: true, onSaved: () => {}, pushUndo: () => {} }));
  it("on, off, or different per shift, over the shifts with a monthly share only", () => {
    const list = [S("orc", { shareAllDays: false }), S("orl"), S("late", { shareLimit: false, shareFewDaysFirst: false })];
    expect(ruleState("shareAllDays", list)).toEqual({ value: "mixed", on: ["ORL"] });
    expect(ruleState("shareFewDaysFirst", list)).toEqual({ value: true, on: ["ORC", "ORL"] });
    const html = box(list);
    expect(text(html)).toContain("Differs by shift: on only for ORL.");
    expect(html.match(/checked=""/g)).toHaveLength(3);
  });
  it("can't be set while no shift has a monthly share", () => {
    const html = box([S("late", { shareLimit: false })]);
    expect(text(html)).toContain("No shift has one yet.");
    expect(html.match(/ disabled=""/g)).toHaveLength(4);
  });
});

describe("the page", () => {
  const page = readFileSync(path.join(__dirname, "../settings-page.tsx"), "utf8");
  it("the shift form has one choice in place of the old checkbox and its four switches", () => {
    expect(page).toMatch(/<FieldRow label="Distribute by"[^]{0,900}<DistributeByField/);
    expect(page).not.toMatch(/label="(Share by FTE|Share over the whole month|People with few possible days go first)"/);
  });
  it("gets how a shift is distributed from the server", () => {
    expect(readFileSync(path.join(__dirname, "../page.tsx"), "utf8")).toContain("distributeBy: st.distributeBy");
  });
});
