import { describe, it, expect } from "vitest";
import { ConfirmGate, confirmKeyAction, confirmTabTarget, type ConfirmAsk } from "../confirm-gate";

// Card #841: YoSched's own "Approve anyway?" dialog in place of the browser's confirm box. The
// question is bound to the operation that asked it: it answers "no" as soon as that operation is
// no longer valid (FM off, Live, another month, the panel closed), and on unmount.
function setup() {
  const shown: (ConfirmAsk | null)[] = [];
  const gate = new ConfirmGate((a) => shown.push(a));
  return { gate, shown, current: () => shown[shown.length - 1] ?? null };
}

describe("ConfirmGate", () => {
  it("shows the question and answers yes or no with the click", async () => {
    const { gate, current } = setup();
    const p = gate.ask("Approve anyway?", () => true);
    expect(current()?.text).toBe("Approve anyway?");
    gate.answer(current()!.id, true);
    await expect(p).resolves.toBe(true);
    expect(current()).toBeNull();
    const q = gate.ask("Again?", () => true);
    gate.answer(current()!.id, false);
    await expect(q).resolves.toBe(false);
  });
  it("answers no, and closes, once the operation is no longer valid", async () => {
    const { gate, current } = setup();
    let valid = true;
    const p = gate.ask("Approve anyway?", () => valid);
    gate.recheck();
    expect(current()).not.toBeNull();
    valid = false;
    gate.recheck();
    await expect(p).resolves.toBe(false);
    expect(current()).toBeNull();
  });
  it("never shows a question whose operation is already invalid", async () => {
    const { gate, shown } = setup();
    await expect(gate.ask("Approve anyway?", () => false)).resolves.toBe(false);
    expect(shown.filter(Boolean)).toHaveLength(0);
  });
  it("a late click on an old question does nothing to the next one", async () => {
    const { gate, current } = setup();
    const p1 = gate.ask("First?", () => true);
    const oldId = current()!.id;
    gate.answer(oldId, false);
    await expect(p1).resolves.toBe(false);
    const p2 = gate.ask("Second?", () => true);
    gate.answer(oldId, true);
    expect(current()?.text).toBe("Second?");
    gate.answer(current()!.id, true);
    await expect(p2).resolves.toBe(true);
  });
  it("a second question answers the first one no", async () => {
    const { gate, current } = setup();
    const p1 = gate.ask("First?", () => true);
    const p2 = gate.ask("Second?", () => true);
    await expect(p1).resolves.toBe(false);
    expect(current()?.text).toBe("Second?");
    gate.answer(current()!.id, true);
    await expect(p2).resolves.toBe(true);
  });
  it("on unmount the open question answers no and closes", async () => {
    const { gate, current } = setup();
    const p = gate.ask("Approve anyway?", () => true);
    gate.cancel();
    await expect(p).resolves.toBe(false);
    expect(current()).toBeNull();
    // A question asked after unmount is refused by its own check (the page is gone).
    let mounted = false;
    await expect(gate.ask("After?", () => mounted)).resolves.toBe(false);
    mounted = true;
  });
});

// Review #5722: Enter on a focused Cancel approved the warned file changes. Enter now presses the
// button that has focus; with focus elsewhere it does nothing (and nothing under the dialog gets it).
describe("confirmKeyAction", () => {
  it("Enter on Cancel is no, never yes", () => {
    expect(confirmKeyAction("Enter", "cancel")).toBe("no");
  });
  it("Enter on Approve anyway is yes", () => {
    expect(confirmKeyAction("Enter", "approve")).toBe("yes");
  });
  it("Enter with focus outside the two buttons answers nothing, but is kept from the grid", () => {
    expect(confirmKeyAction("Enter", "other")).toBe("swallow");
  });
  it("Escape is no wherever focus is", () => {
    for (const f of ["cancel", "approve", "other"] as const) expect(confirmKeyAction("Escape", f)).toBe("no");
  });
  it("other keys pass through (Space presses the focused button)", () => {
    for (const k of [" ", "a", "+", "!"]) expect(confirmKeyAction(k, "approve")).toBe("pass");
  });
  it("Tab is kept by the dialog wherever focus is (card #847)", () => {
    for (const f of ["cancel", "approve", "other"] as const) expect(confirmKeyAction("Tab", f)).toBe("tab");
  });
});

// Card #847: Tab and Shift+Tab never leave the dialog; they cycle between its two buttons.
describe("confirmTabTarget", () => {
  it("cycles Cancel and Approve anyway both ways", () => {
    for (const shift of [false, true]) {
      expect(confirmTabTarget("cancel", shift)).toBe("approve");
      expect(confirmTabTarget("approve", shift)).toBe("cancel");
    }
  });
  it("from outside the buttons, Tab goes to Cancel and Shift+Tab to Approve anyway", () => {
    expect(confirmTabTarget("other", false)).toBe("cancel");
    expect(confirmTabTarget("other", true)).toBe("approve");
  });
});
