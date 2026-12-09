"use client";

import { useEffect, useRef } from "react";
import { confirmKeyAction, confirmTabTarget, type ConfirmAsk, type ConfirmFocus } from "@/lib/confirm-gate";

/**
 * Card #841: YoSched's own confirmation (in place of the browser's "yologiq.com says" box), for
 * file changes that break scheduling rules. Focus starts on Cancel. Enter presses the button that
 * has focus (review #5722: never Approve from Cancel), Escape = Cancel; both are taken here first
 * (capture on window) so no dialog or grid listener under it also acts on them. Card #847: focus
 * stays inside: Tab cycles the two buttons, and focus that lands outside the box comes back to
 * Cancel, so Space can never press a button behind it.
 */
export function ConfirmDialog({ ask, onAnswer }: { ask: ConfirmAsk; onAnswer: (id: number, yes: boolean) => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const approveRef = useRef<HTMLButtonElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    cancelRef.current?.focus();
  }, [ask.id]);
  useEffect(() => {
    const focusedButton = (): ConfirmFocus =>
      document.activeElement === cancelRef.current ? "cancel" : document.activeElement === approveRef.current ? "approve" : "other";
    function onKey(e: KeyboardEvent) {
      const act = confirmKeyAction(e.key, focusedButton());
      if (act === "pass") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (act === "tab") {
        (confirmTabTarget(focusedButton(), e.shiftKey) === "approve" ? approveRef : cancelRef).current?.focus();
        return;
      }
      if (act !== "swallow") onAnswer(ask.id, act === "yes");
    }
    function onFocusIn(e: FocusEvent) {
      if (!boxRef.current?.contains(e.target as Node)) cancelRef.current?.focus();
    }
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocusIn, true);
    };
  }, [ask.id, onAnswer]);
  return (
    <div data-print-hide className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50">
      <div ref={boxRef} role="alertdialog" aria-modal="true" aria-labelledby="yosched-confirm-title" className="w-full max-w-md rounded-lg border border-slate-600 bg-slate-800 p-4 shadow-xl">
        <h2 id="yosched-confirm-title" className="mb-2 text-sm font-semibold text-orange-200">Approve file changes?</h2>
        <p className="mb-4 max-h-[50vh] overflow-y-auto whitespace-pre-line text-sm text-slate-200">{ask.text}</p>
        <div className="flex justify-end gap-2">
          <button ref={cancelRef} onClick={() => onAnswer(ask.id, false)} className="rounded bg-slate-700 px-3 py-1 text-sm text-slate-200 hover:bg-slate-600">
            Cancel
          </button>
          <button ref={approveRef} onClick={() => onAnswer(ask.id, true)} className="rounded bg-orange-700 px-3 py-1 text-sm text-orange-50 hover:bg-orange-600">
            Approve anyway
          </button>
        </div>
      </div>
    </div>
  );
}
