import { describe, it, expect } from "vitest";
import { sendFileBatches, type SendDeps } from "../file-change-send";
import type { FileBatch } from "../file-change-decide";

// Card #648 slice 4: one send loop for the buttons, the keys and the conflict panel. The panel's
// choices travel with each request; a warning is confirmed once and resent with the same key; a
// refusal because the page is out of date asks for a fresh read and stops.

const batch = (importId: string, over: Partial<FileBatch> = {}): FileBatch => ({ importId, decisions: [{ cellId: `c-${importId}`, revision: "r", action: "approve", version: "V" }], ...over });
function deps(replies: ({ ok: boolean; status: number; json: unknown } | null)[], confirm = true) {
  const sent: Record<string, unknown>[] = [];
  let n = 0;
  const d: SendDeps = {
    post: async (body) => { sent.push(body as Record<string, unknown>); return replies.shift() ?? null; },
    confirm: () => confirm,
    key: () => `k${++n}`,
  };
  return { d, sent };
}

describe("sendFileBatches", () => {
  it("sends the panel's choices with the decisions (and nothing extra for a plain batch)", async () => {
    const { d, sent } = deps([{ ok: true, status: 200, json: { approved: 1, cells: 1 } }, { ok: true, status: 200, json: { rejected: 1 } }]);
    const competitors = [{ importId: "imp2", cellId: "c2", proposalKey: "none", revision: "r2" }];
    const r = await sendFileBatches([batch("imp1", { conflictAck: ["c-imp1"], choiceAck: true, competitors }), batch("imp3")], d);
    expect(sent[0]).toEqual({ importId: "imp1", decisions: batch("imp1").decisions, seenWarnings: [], applyKey: "k1", conflictAck: ["c-imp1"], choiceAck: true, competitors });
    expect(sent[1]).toEqual({ importId: "imp3", decisions: batch("imp3").decisions, seenWarnings: [], applyKey: "k2" });
    expect(r).toEqual({ total: { approved: 1, rejected: 1, alreadyMatched: 0 }, wrote: true, problem: null, stale: false, stopped: false });
  });

  it("a warning is confirmed once and resent as seen with the same key", async () => {
    const { d, sent } = deps([{ ok: false, status: 409, json: { unseen: ["hard|a|2026-12-05|Too many nights"] } }, { ok: true, status: 200, json: { approved: 1, cells: 1 } }]);
    const r = await sendFileBatches([batch("imp1", { conflictAck: ["c-imp1"] })], d);
    expect(sent.map((s) => [s.applyKey, s.seenWarnings, s.conflictAck])).toEqual([["k1", [], ["c-imp1"]], ["k1", ["hard|a|2026-12-05|Too many nights"], ["c-imp1"]]]);
    expect(r.wrote).toBe(true);
  });

  it("a declined warning sends nothing more", async () => {
    const { d, sent } = deps([{ ok: false, status: 409, json: { unseen: ["x"] } }], false);
    const r = await sendFileBatches([batch("imp1"), batch("imp2")], d);
    expect(sent).toHaveLength(1);
    expect(r).toMatchObject({ problem: "Nothing approved.", stale: false, wrote: false });
  });

  for (const k of ["decided", "staleCells", "competitors", "needChoice"]) {
    it(`a 409 with ${k} stops, says the server's words and asks for a fresh read`, async () => {
      const { d, sent } = deps([{ ok: false, status: 409, json: { error: `refused (${k})`, [k]: [] } }]);
      const r = await sendFileBatches([batch("imp1"), batch("imp2")], d);
      expect(sent).toHaveLength(1);
      expect(r).toMatchObject({ problem: `refused (${k})`, stale: true, wrote: false });
    });
  }

  it("a network failure or a bad request is a problem, not a fresh read", async () => {
    expect(await sendFileBatches([batch("imp1")], deps([null]).d)).toMatchObject({ problem: "The file changes could not be decided. Try again.", stale: false });
    expect(await sendFileBatches([batch("imp1")], deps([{ ok: false, status: 400, json: { error: "That value is not one the file gives." } }]).d)).toMatchObject({ problem: "That value is not one the file gives.", stale: false });
  });

  it("every other refusal (a replaced or forgotten upload, a blocking warning) asks for a fresh read (review #3850)", async () => {
    expect(await sendFileBatches([batch("imp1")], deps([{ ok: false, status: 409, json: { error: "The file was replaced." } }]).d)).toMatchObject({ problem: "The file was replaced.", stale: true });
    expect(await sendFileBatches([batch("imp1")], deps([{ ok: false, status: 404, json: { error: "gone" } }]).d)).toMatchObject({ stale: true });
  });

  it("stops before a prompt or a send once the operation is over (panel closed, page gone, Live) (review #3850)", async () => {
    let alive = true;
    let asked = 0;
    const { d, sent } = deps([{ ok: false, status: 409, json: { unseen: ["x"] } }, { ok: true, status: 200, json: { approved: 1 } }]);
    d.confirm = () => { asked++; return true; };
    const p = sendFileBatches([batch("imp1"), batch("imp2")], { ...d, post: async (b) => { const r = await d.post(b); alive = false; return r; } }, () => alive);
    const r = await p;
    expect(asked).toBe(0);
    expect(sent).toHaveLength(1);
    expect(r).toMatchObject({ problem: null, wrote: false, stopped: true });
    // Not alive at the start: nothing is sent.
    const z = deps([]);
    expect(await sendFileBatches([batch("imp1")], z.d, () => false)).toMatchObject({ stopped: true });
    expect(z.sent).toHaveLength(0);
  });

  it("an earlier batch's writes are kept when a later one is refused", async () => {
    const { d } = deps([{ ok: true, status: 200, json: { approved: 2, cells: 2 } }, { ok: false, status: 409, json: { error: "gone", decided: ["x"] } }]);
    expect(await sendFileBatches([batch("imp1"), batch("imp2")], d)).toMatchObject({ wrote: true, problem: "gone", stale: true, total: { approved: 2 } });
  });
});
