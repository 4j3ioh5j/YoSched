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
 */
import { StatusOpRecorder, type StatusOp } from "./request-undo-ops";

export type BatchPatchResult<S extends string> = {
  ok: boolean;
  refusal?: string;
  refusalText?: string;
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
  /** After each answer: the caller puts the request back (failed), or marks it flagged. */
  onResult?: (id: string, outcome: BatchOutcome, r: BatchPatchResult<S>) => void;
  /** After each answer: how many of the batch have been answered. */
  onProgress?: (done: number, total: number) => void;
}): Promise<BatchResult<S>> {
  const recorder = new StatusOpRecorder<S>(o.preStatus, o.fallback);
  const out: BatchResult<S> = { ops: recorder.ops, failed: 0, busy: 0, flagged: 0, stillScheduled: [] };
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
      o.onResult?.(id, "flagged", r);
    } else if (r.ok) {
      recorder.record(id, o.target);
      for (const ar of r.affected?.requests ?? []) recorder.record(ar.id, ar.status);
      for (const s of r.stillScheduled ?? []) out.stillScheduled.push({ staffId: o.staffOf(id), date: s.date, code: s.code });
      o.onResult?.(id, "ok", r);
    } else {
      out.failed++;
      if (r.refusal === "busy") { out.busy++; out.busyText ??= r.refusalText; }
      o.onResult?.(id, "failed", r);
    }
    o.onProgress?.(++done, o.ids.length);
  }
  return out;
}
