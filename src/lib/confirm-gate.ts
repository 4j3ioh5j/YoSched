/**
 * Card #841: YoSched's own "Approve anyway?" question, in place of the browser's confirm box.
 * One question at a time, bound to the operation that asked it: it answers "no" as soon as that
 * operation is no longer valid (recheck), when a newer question replaces it, and on unmount
 * (cancel). A click on an older question (a stale id) does nothing.
 */
export type ConfirmAsk = { id: number; text: string };

type Open = { id: number; resolve: (yes: boolean) => void; stillValid: () => boolean };

export class ConfirmGate {
  private seq = 0;
  private open: Open | null = null;

  constructor(private readonly onChange: (ask: ConfirmAsk | null) => void) {}

  ask(text: string, stillValid: () => boolean): Promise<boolean> {
    this.settle(false, false);
    if (!stillValid()) { this.onChange(null); return Promise.resolve(false); }
    const id = ++this.seq;
    return new Promise<boolean>((resolve) => {
      this.open = { id, resolve, stillValid };
      this.onChange({ id, text });
    });
  }

  answer(id: number, yes: boolean): void {
    if (this.open?.id === id) this.settle(yes, true);
  }

  recheck(): void {
    if (this.open && !this.open.stillValid()) this.settle(false, true);
  }

  cancel(): void {
    this.settle(false, true);
  }

  private settle(yes: boolean, close: boolean): void {
    const o = this.open;
    if (!o) return;
    this.open = null;
    if (close) this.onChange(null);
    o.resolve(yes);
  }
}

/** Which part of the dialog has focus when a key is pressed. */
export type ConfirmFocus = "cancel" | "approve" | "other";

/**
 * Review #5722: what a key does while the dialog is open. Enter presses the button that has focus
 * (never "yes" from Cancel); with focus outside both buttons it answers nothing ("swallow": kept
 * from the grid and any dialog under it). Escape is always "no". Tab is kept by the dialog (card
 * #847: see confirmTabTarget). Other keys pass through, so Space presses the focused button as usual.
 */
export function confirmKeyAction(key: string, focus: ConfirmFocus): "yes" | "no" | "swallow" | "tab" | "pass" {
  if (key === "Escape") return "no";
  if (key === "Tab") return "tab";
  if (key !== "Enter") return "pass";
  return focus === "approve" ? "yes" : focus === "cancel" ? "no" : "swallow";
}

/**
 * Card #847: where Tab (or Shift+Tab) moves focus while the dialog is open. It never leaves the
 * dialog: it cycles between its two buttons; from anywhere else it goes to Cancel (Shift+Tab: to
 * Approve anyway, the last one).
 */
export function confirmTabTarget(focus: ConfirmFocus, shift: boolean): "cancel" | "approve" {
  if (focus === "cancel") return "approve";
  if (focus === "approve") return "cancel";
  return shift ? "approve" : "cancel";
}
