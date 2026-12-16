import { describe, it, expect } from "vitest";
import { runRequestStatusBatch, type BatchPatchResult } from "../request-batch";
import { undoOrder } from "../request-undo-ops";

// Card #993 slice P6: the request batch, with answers that arrive late and out of step.

type S = "pending" | "approved" | "declined";

/** A PATCH whose answer the test releases by hand. */
function deferredPatch() {
  const calls: { id: string; target: S; resolve: (r: BatchPatchResult<S>) => void; reject: (e: unknown) => void }[] = [];
  const patch = (id: string, target: S) => new Promise<BatchPatchResult<S>>((resolve, reject) => { calls.push({ id, target, resolve, reject }); });
  return { calls, patch };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const pre = new Map<string, S>([["r1", "pending"], ["r2", "pending"], ["r3", "pending"], ["n1", "pending"]]);

describe("runRequestStatusBatch", () => {
  it("one PATCH at a time, in order; progress follows the frozen batch", async () => {
    const { calls, patch } = deferredPatch();
    const progress: [number, number][] = [];
    const run = runRequestStatusBatch<S>({ ids: ["r1", "r2"], target: "approved", preStatus: pre, fallback: "pending", patch, staffOf: () => "a", onProgress: (d, t) => progress.push([d, t]) });
    await tick();
    expect(calls.map((c) => c.id)).toEqual(["r1"]); // the second waits for the first answer
    calls[0].resolve({ ok: true });
    await tick();
    expect(calls.map((c) => c.id)).toEqual(["r1", "r2"]);
    expect(progress).toEqual([[1, 2]]);
    calls[1].resolve({ ok: true });
    const res = await run;
    expect(progress).toEqual([[1, 2], [2, 2]]);
    expect(res.ops).toEqual([{ id: "r1", from: "pending", to: "approved" }, { id: "r2", from: "pending", to: "approved" }]);
  });

  it("partial failure: Undo gets only what the server applied, with the cascade after its cause", async () => {
    const { calls, patch } = deferredPatch();
    const results: [string, string][] = [];
    const run = runRequestStatusBatch<S>({ ids: ["r1", "r2", "r3"], target: "approved", preStatus: pre, fallback: "pending", patch, staffOf: () => "a", onResult: (id, o) => results.push([id, o]) });
    await tick();
    calls[0].resolve({ ok: true, affected: { requests: [{ id: "n1", status: "approved" }] } }); // co-approved a neighbor
    await tick();
    calls[1].resolve({ ok: false, refusal: "busy", refusalText: "Another save is running" });
    await tick();
    calls[2].reject(new Error("network")); // a thrown PATCH is a failure, not an abort
    const res = await run;
    expect(results).toEqual([["r1", "ok"], ["r2", "failed"], ["r3", "failed"]]);
    expect(res.failed).toBe(2);
    expect(res.busy).toBe(1);
    expect(res.busyText).toBe("Another save is running");
    expect(res.ops).toEqual([{ id: "r1", from: "pending", to: "approved" }, { id: "n1", from: "pending", to: "approved" }]);
    // Undo replays newest first: the neighbor before the approval that moved it.
    expect(undoOrder(res.ops).map((o) => o.id)).toEqual(["n1", "r1"]);
  });

  it("a flagged approval records nothing for Undo and keeps its reason", async () => {
    const { calls, patch } = deferredPatch();
    const run = runRequestStatusBatch<S>({ ids: ["r1", "r2"], target: "approved", preStatus: pre, fallback: "pending", patch, staffOf: () => "a" });
    await tick();
    calls[0].resolve({ ok: true, flagged: true, flaggedReason: "Over the maximum" });
    await tick();
    calls[1].resolve({ ok: true, flagged: true, flaggedReason: "Second reason" });
    const res = await run;
    expect(res.flagged).toBe(2);
    expect(res.flaggedReason).toBe("Over the maximum");
    expect(res.ops).toEqual([]);
  });

  it("a shift still on the schedule after a reset is reported with the request's person", async () => {
    const { calls, patch } = deferredPatch();
    const run = runRequestStatusBatch<S>({ ids: ["r1"], target: "pending", preStatus: new Map([["r1", "approved"]]), fallback: "pending", patch, staffOf: (id) => (id === "r1" ? "b" : "?") });
    await tick();
    calls[0].resolve({ ok: true, stillScheduled: [{ date: "2027-01-03", code: "D" }] });
    const res = await run;
    expect(res.stillScheduled).toEqual([{ staffId: "b", date: "2027-01-03", code: "D" }]);
    expect(res.ops).toEqual([{ id: "r1", from: "approved", to: "pending" }]);
  });

  it("finishes the batch when the page moves on (month change / unmount): every answer is handled, the promise settles", async () => {
    const { calls, patch } = deferredPatch();
    let mounted = true;
    const seen: string[] = [];
    const run = runRequestStatusBatch<S>({ ids: ["r1", "r2"], target: "declined", preStatus: pre, fallback: "pending", patch, staffOf: () => "a",
      onResult: (id) => { if (mounted) seen.push(id); } });
    await tick();
    mounted = false; // the grid went away while r1 was on its way
    calls[0].resolve({ ok: true });
    await tick();
    calls[1].resolve({ ok: true });
    const res = await run; // settles, so the caller's finally clears its busy flag
    expect(seen).toEqual([]);
    expect(res.ops.map((o) => o.id)).toEqual(["r1", "r2"]);
  });

  it("an empty batch makes no PATCH and settles at once", async () => {
    const { calls, patch } = deferredPatch();
    const res = await runRequestStatusBatch<S>({ ids: [], target: "approved", preStatus: pre, fallback: "pending", patch, staffOf: () => "a" });
    expect(calls).toEqual([]);
    expect(res).toMatchObject({ ops: [], failed: 0, flagged: 0 });
  });
});

// Card #998: a request that fails or is flagged goes back to its latest CONFIRMED status. An
// earlier PATCH of the same batch may have moved it on the server (a co-approval): putting back
// the pre-batch "pending" would show a status the server no longer has.
describe("runRequestStatusBatch: what a failed request goes back to (card #998)", () => {
  it("a request co-approved earlier in the batch, whose own PATCH fails, stays approved", async () => {
    const { calls, patch } = deferredPatch();
    const back: [string, string, S][] = [];
    const run = runRequestStatusBatch<S>({ ids: ["r1", "r2", "r3"], target: "approved", preStatus: pre, fallback: "pending", patch, staffOf: () => "a",
      onResult: (id, o, _r, restoreTo) => back.push([id, o, restoreTo]) });
    await tick();
    calls[0].resolve({ ok: true, affected: { requests: [{ id: "r2", status: "approved" }] } }); // r1 co-approves r2
    await tick();
    calls[1].resolve({ ok: false, refusal: "busy" }); // r2's own PATCH fails
    await tick();
    calls[2].resolve({ ok: false, refusal: "other" }); // r3 was never moved: back to pending
    await run;
    expect(back).toEqual([["r1", "ok", "approved"], ["r2", "failed", "approved"], ["r3", "failed", "pending"]]);
  });

  it("a flagged request goes back to its latest confirmed status too", async () => {
    const { calls, patch } = deferredPatch();
    const back: [string, S][] = [];
    const run = runRequestStatusBatch<S>({ ids: ["r1", "r2"], target: "declined", preStatus: new Map<string, S>([["r1", "approved"], ["r2", "approved"]]), fallback: "pending", patch, staffOf: () => "a",
      onResult: (id, _o, _r, restoreTo) => back.push([id, restoreTo]) });
    await tick();
    calls[0].resolve({ ok: true, affected: { requests: [{ id: "r2", status: "pending" }] } }); // the cascade reset r2
    await tick();
    calls[1].resolve({ ok: true, flagged: true, flaggedReason: "Over the maximum" });
    await run;
    expect(back).toEqual([["r1", "declined"], ["r2", "pending"]]);
  });

  it("a request missing from the pre-batch statuses goes back to the fallback", async () => {
    const { calls, patch } = deferredPatch();
    const back: S[] = [];
    const run = runRequestStatusBatch<S>({ ids: ["zz"], target: "approved", preStatus: pre, fallback: "pending", patch, staffOf: () => "a",
      onResult: (_id, _o, _r, restoreTo) => back.push(restoreTo) });
    await tick();
    calls[0].resolve({ ok: false });
    await run;
    expect(back).toEqual(["pending"]);
  });
});

// Card #998 review warning (#6997): a flagged approval is new server evidence. The route writes the
// request back to pending (with the reason) and sends that status and the affected window; the
// request goes back to what the server just said, not to an earlier co-approval.
describe("runRequestStatusBatch: a flagged answer is the latest word (card #998 follow-up)", () => {
  it("co-approved by an earlier approval, then flagged on its own: back to pending, as the server wrote it", async () => {
    const { calls, patch } = deferredPatch();
    const back: [string, string, S][] = [];
    const run = runRequestStatusBatch<S>({ ids: ["r1", "r2"], target: "approved", preStatus: pre, fallback: "pending", patch, staffOf: () => "a",
      onResult: (id, o, _r, restoreTo) => back.push([id, o, restoreTo]) });
    await tick();
    calls[0].resolve({ ok: true, affected: { requests: [{ id: "r2", status: "approved" }] } }); // r1 co-approves r2
    await tick();
    calls[1].resolve({ ok: true, flagged: true, flaggedReason: "Over the maximum", status: "pending", affected: { requests: [{ id: "r2", status: "pending" }, { id: "n1", status: "approved" }] } });
    const res = await run;
    expect(back).toEqual([["r1", "ok", "approved"], ["r2", "flagged", "pending"]]);
    // A flagged answer applied nothing: Undo still holds only r1 and its co-approval.
    expect(res.ops).toEqual([{ id: "r1", from: "pending", to: "approved" }, { id: "r2", from: "pending", to: "approved" }]);
  });

  it("the answer's own status counts even when the window does not list the request", async () => {
    const { calls, patch } = deferredPatch();
    const back: S[] = [];
    const run = runRequestStatusBatch<S>({ ids: ["r1", "r2"], target: "approved", preStatus: pre, fallback: "pending", patch, staffOf: () => "a",
      onResult: (_id, _o, _r, restoreTo) => back.push(restoreTo) });
    await tick();
    calls[0].resolve({ ok: true, affected: { requests: [{ id: "r2", status: "approved" }] } });
    await tick();
    calls[1].resolve({ ok: true, flagged: true, status: "pending" });
    await run;
    expect(back).toEqual(["approved", "pending"]);
  });

  it("a flagged answer's window also updates later restores in the batch", async () => {
    const { calls, patch } = deferredPatch();
    const back: [string, S][] = [];
    const run = runRequestStatusBatch<S>({ ids: ["r1", "r2", "r3"], target: "approved", preStatus: pre, fallback: "pending", patch, staffOf: () => "a",
      onResult: (id, _o, _r, restoreTo) => back.push([id, restoreTo]) });
    await tick();
    calls[0].resolve({ ok: true, affected: { requests: [{ id: "r3", status: "approved" }] } });
    await tick();
    calls[1].resolve({ ok: true, flagged: true, status: "pending", affected: { requests: [{ id: "r3", status: "pending" }] } });
    await tick();
    calls[2].resolve({ ok: false, refusal: "other" });
    await run;
    expect(back).toEqual([["r1", "approved"], ["r2", "pending"], ["r3", "pending"]]);
  });
});
