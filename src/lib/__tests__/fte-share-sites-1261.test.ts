import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

// Card #1261: the share limit has to be judged wherever the engine writes a cell. Every write is listed here
// with how it is judged; a new one fails this test until someone decides that and adds it.
const SITES: Record<string, [text: string, count?: number][]> = {
  "judged before the write (isAvailable, shareRefuses or exchangeOverShare)": [
    ["assign(chosen.id, date, st, `${st.code} (finishes pair"],
    ["assign(chosen.id, bridge, st, `Holiday weekend"],
    ["assign( staff.id, d, st, `${st.code} (min target:"], // a person's own hard minimum beats the share
    ["assign(staff.id, date, shift, `${shift.code} to fill hours"],
    ["applyRepairCell(best.aId,"], ["applyRepairCell(best.bId,"],
    ['assign(p.id, d, fillShift, "Refill after requested leave'],
    ["assign(p.id, d, fillShift, `Refill after rearranging"],
    ['assign(p.id, d, fillShift, "Refill after giving up'],
  ],
  "judged, and over the share only for an uncovered day, with a warning": [
    ["assign(p.id, s.date, st, `Holiday rule"],
    ["assign(chosen.id, sat, st, `Weekend"], ["assign(chosen.id, sun, st, `Weekend"],
    ["assign(chosen.id, date, st, `Holiday ${st.code}"],
    ["assign(chosen.id, date, st, `${st.code} (paired dist"], ["assign(chosen.id, date, st, `${st.code} (unpaired remainder"],
    ["assign(s.p.id, date, st, `${st.code} (single, makes the hours exact)"], // card #1266: over the share only on days no group could use
    ["assign( chosen.id, date, st, `${st.code} (even dist"], ["assign(chosen.id, date, st, `${st.code} (day of a holiday rule"],
    ["assign(p.id, date, st, reason, step, confidence)"],
    ["assign(chosen.id, sat, st, reason(chosen)"], ["placeSecondDay(chosen.id, st,"], // the closing weekend: judged as one pair
  ],
  "goes with a first day a Live edit gave out, which stands": [["placeSecondDay(p.id, st,"]],
  "judged after the write, on the end state (endStateOk), and undone": [
    ["repairSet(A.id, d, bSt,"], ["repairSet(B.id, d, aSt,"], ["repairSet(A.id, d, S,"], ["repairSet(A.id, d, W,"],
    ["repairSet(A.id, d, fill,"], ["repairSet(B.id, d, fill,", 2], ["repairSet(p.id, L, fill,"],
    ["repairSet(A.id, next, spec.follower,"],
    ["repairSet(to.id, d, S,"], // card #1267: except for whoever is short of a hard minimum, which beats the share
  ],
  "a request: an approved one stands, a pending one as shareRequestsOver says": [["assign(staff.id, date, st, `Approved shift request:", 2], ["assign(p.id, date, st, `Requested ${st.code} after a requested"]],
  "a required follower: judged with the shift that brings it (shareChanges)": [["assign(staffId, next, spec.follower,"]],
  "a trade of two days of one shift: nobody's count changes": [["grid.set(kA2, { ...cA })"], ["grid.set(kB1, { ...cB })"]],
  "always stands: set by hand, leave, or a day off": [
    ["grid.set(`${a.staffId}:${a.date}`,"], ["assign( sc.staffId, date, st, `Standing commitment"],
    ["assign(staff.id, date, offShift,", 2], ["assign(staff.id, date, leaveSt,"], ["assign(staff.id, date, holShift,"],
    ["grid.set(key, { ...c, shiftTypeId: off.id,", 2],
  ],
  "takes a cell away": [["repairSet(A.id, d, null,", 2], ["repairSet(B.id, next, null,"], ["repairSet(p.id, H, null,"], ["repairSet(p.id, d, null,"]],
  "the body of assign, applyRepairCell and repairSet": [
    ["grid.set(key, { shiftTypeId: shiftType.id,"], ['grid.set(key, { shiftTypeId: st.id, code: st.code, locked: false, noCount: false, step: "repair" })'],
    ["grid.set(key, { shiftTypeId: st.id, code: st.code, locked: false, noCount, step })"],
  ],
  "a trial, taken back": [
    ["grid.set(key, { shiftTypeId: x.id,"], ["grid.set(key, { shiftTypeId: st.id, code: st.code, locked: false, noCount: false, step: `weekend-"],
    ["grid.set(`${staff.id}:${d}`, { shiftTypeId: st.id,"],
  ],
  "puts back what was there": [
    ["grid.set(k, v)", 2], ["grid.set(k, { ...v })"], ["grid.set(kA1, cA)"], ["grid.set(kB2, cB)"], ["grid.set(key, was)"], ["grid.set(key, fc)"],
    ["grid.set(`${staff.id}:${date}`, cur)"], ["grid.set(e.key, { ...e.prev })"], ["grid.set(`${p.id}:${d}`, prior)"],
    ["grid.set(`${staffId}:${date}`, cell)"], ["grid.set(key, cell)", 3],
  ],
};

it("every place the engine writes a cell is classified for the share limit", () => {
  const src = readFileSync(path.join(__dirname, "../auto-scheduler.ts"), "utf8");
  const found = [...src.matchAll(/(?<!Object\.|function )\b(?:assign|repairSet|applyRepairCell|placeSecondDay)\((?!\))|\bgrid\.set\(/g)]
    .map((m) => ({ line: src.slice(0, m.index).split("\n").length, text: src.slice(m.index, m.index + 300).replace(/\s+/g, " ") }));
  expect(found.length).toBeGreaterThan(50);
  const listed = Object.values(SITES).flat();
  expect(found.filter((f) => listed.filter(([t]) => f.text.startsWith(t)).length !== 1).map((f) => `line ${f.line}: ${f.text.slice(0, 90)}`)).toEqual([]);
  expect(listed.filter(([t, n = 1]) => found.filter((f) => f.text.startsWith(t)).length !== n).map(([t]) => t)).toEqual([]);
});
