/**
 * Card #993 slice P6: one approve / deny / reset batch of requests, run one PATCH at a time (the
 * loop of the grid's handleRequestSetStatus, moved here so it can be tested with slow answers).
 *
 * The ids are decided by the caller from its PRE-BATCH snapshot (so a cascade from an earlier
 * PATCH can't make the batch order-dependent). That snapshot only knows this browser's changes:
 * the PATCH sends no expected status, so a decision made meanwhile in another browser is not
 * detected here.
 *
 * Undo gets only what the server applied: each successful change, then the neighbors its cascade
 * moved, in the order they happened (card #70). A failed or flagged request records nothing.
 *
 * Card #998: each answer comes with the request's latest CONFIRMED status (restoreTo): the
 * pre-batch status, then whatever the server said since (this batch's own changes and their
 * cascades). A failed or flagged request goes back to that, not to its pre-batch status: an
 * earlier PATCH may have co-approved it. A flagged answer is server evidence too (the route wrote
 * the request back to pending): its window and its own status count for restoreTo, but nothing of
 * it is recorded for Undo, since nothing was applied.
 */
import { StatusOpRecorder, type StatusOp } from "./request-undo-ops";

export type BatchPatchResult<S extends string> = {
  ok: boolean;
  refusal?: string;
  refusalText?: string;
  /** The request's status in the answer, when the server sent one (a flagged approval: pending). */
  status?: S;
  affected?: { requests?: { id: string; status: S }[] };
  stillScheduled?: { date: string; code: string }[];
  flagged?: boolean;
  flaggedReason?: string | null;
};

export type BatchOutcome = "ok" | "flagged" | "failed";

export type BatchResult<S extends string> = {
  ops: StatusOp<S>[];
  failed: number;
  busy: number;
  busyText?: string;
  flagged: number;
  flaggedReason?: string;
  stillScheduled: { staffId: string; date: string; code: string }[];
};

export async function runRequestStatusBatch<S extends string>(o: {
  ids: readonly string[];
  target: S;
  preStatus: ReadonlyMap<string, S>;
  fallback: S;
  patch: (id: string, target: S) => Promise<BatchPatchResult<S>>;
  staffOf: (id: string) => string;
  /** After each answer: the caller puts the request back to restoreTo (failed), or marks it flagged. */
  onResult?: (id: string, outcome: BatchOutcome, r: BatchPatchResult<S>, restoreTo: S) => void;
  /** After each answer: how many of the batch have been answered. */
  onProgress?: (done: number, total: number) => void;
}): Promise<BatchResult<S>> {
  const recorder = new StatusOpRecorder<S>(o.preStatus, o.fallback);
  const out: BatchResult<S> = { ops: recorder.ops, failed: 0, busy: 0, flagged: 0, stillScheduled: [] };
  const confirmed = new Map(o.preStatus);
  const confirmedOf = (id: string): S => confirmed.get(id) ?? o.fallback;
  let done = 0;
  for (const id of o.ids) {
    let r: BatchPatchResult<S>;
    try {
      r = await o.patch(id, o.target);
    } catch {
      r = { ok: false, refusal: "other" };
    }
    if (r.ok && r.flagged) {
      // Card #67: the approval could not be honored without breaking a hard rule; the request
      // stayed pending on the server.
      out.flagged++;
      out.flaggedReason ??= r.flaggedReason ?? undefined;
      for (const ar of r.affected?.requests ?? []) confirmed.set(ar.id, ar.status);
      if (r.status !== undefined) confirmed.set(id, r.status);
      o.onResult?.(id, "flagged", r, confirmedOf(id));
    } else if (r.ok) {
      recorder.record(id, o.target);
      confirmed.set(id, o.target);
      for (const ar of r.affected?.requests ?? []) { recorder.record(ar.id, ar.status); confirmed.set(ar.id, ar.status); }
      for (const s of r.stillScheduled ?? []) out.stillScheduled.push({ staffId: o.staffOf(id), date: s.date, code: s.code });
      o.onResult?.(id, "ok", r, confirmedOf(id));
    } else {
      out.failed++;
      if (r.refusal === "busy") { out.busy++; out.busyText ??= r.refusalText; }
      o.onResult?.(id, "failed", r, confirmedOf(id));
    }
    o.onProgress?.(++done, o.ids.length);
  }
  return out;
}
