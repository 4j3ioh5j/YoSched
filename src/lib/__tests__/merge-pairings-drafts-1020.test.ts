import { describe, it, expect } from "vitest";
import { SaveLedger, settleReply, batchOf, draftAfterPick, draftKey, footText, reconcileDrafts, type Drafts } from "../merge-pairings-drafts";
import type { PairingRow } from "../merge-pairing";
import { forgetChangedPairings } from "../merge-reconcile";

// Card #1020 (Pairings Save/Cancel, mockup M1c rev 2): a change waits on screen until Save. Each draft
// keeps the owner its row showed when the change was made (`expect`), never a newer one: Save then
// refuses a row someone else changed meanwhile, and a reload never quietly re-bases a draft.

const row = (text: string, to: string | null, extra: Partial<PairingRow> = {}): PairingRow =>
  ({ text, normalized: text.toUpperCase(), to, createdAt: null, createdBy: null, ...extra });
const list = (codes: PairingRow[], names: PairingRow[]) => ({ codes, names });

describe("card #1020: drafts", () => {
  it("a pick records the row's owner as shown; picking the stored owner again is no change", () => {
    let d: Drafts = new Map();
    d = draftAfterPick(d, "code", row("PreOp", "pre"), "pain");
    expect([...d.values()]).toEqual([{ kind: "code", text: "PreOp", normalized: "PREOP", to: "pain", expect: "pre" }]);
    d = draftAfterPick(d, "code", row("PreOp", "pre"), "orc");
    expect(d.get(draftKey("code", "PREOP"))).toMatchObject({ to: "orc", expect: "pre" });
    d = draftAfterPick(d, "code", row("PreOp", "pre"), "pre");
    expect(d.size).toBe(0);
  });

  it("Remove is a draft to no one; the same text as a code and as a name are two rows", () => {
    let d: Drafts = new Map();
    d = draftAfterPick(d, "name", row("Kim Z", "s9"), null);
    d = draftAfterPick(d, "code", row("Kim Z", "!skip"), "d");
    expect(d.size).toBe(2);
    expect(d.get(draftKey("name", "KIM Z"))).toMatchObject({ to: null, expect: "s9" });
  });

  it("a draft never changes the map it was given (React state)", () => {
    const d: Drafts = new Map();
    draftAfterPick(d, "code", row("A", null), "d");
    expect(d.size).toBe(0);
  });

  it("the batch sends each draft's text, owner and the owner it was made against", () => {
    let d: Drafts = new Map();
    d = draftAfterPick(d, "name", row("Jdoe", "s1"), "s2");
    d = draftAfterPick(d, "code", row("CALL*", null), "!skip");
    expect(batchOf(d)).toEqual([
      { kind: "name", text: "Jdoe", to: "s2", expect: "s1" },
      { kind: "code", text: "CALL*", to: "!skip", expect: null },
    ]);
  });

  it("the count under the list", () => {
    expect(footText(0)).toBe("");
    expect(footText(1)).toBe("1 change not saved yet");
    expect(footText(2)).toBe("2 changes not saved yet");
  });
});

describe("card #1020: after every reload, drafts are checked against the list", () => {
  const d0 = (): Drafts => {
    let d: Drafts = new Map();
    d = draftAfterPick(d, "code", row("PREOP", "pre"), "pain"); // a move
    d = draftAfterPick(d, "name", row("KIM", "s9"), null); // a removal
    d = draftAfterPick(d, "name", row("JDOE", "s1"), "s2"); // another move
    return d;
  };

  it("unchanged rows keep their drafts, with the same expect", () => {
    const r = reconcileDrafts(d0(), list([row("PREOP", "pre")], [row("KIM", "s9"), row("JDOE", "s1")]));
    expect(r.stale).toEqual([]);
    expect([...r.drafts.values()]).toEqual([...d0().values()]);
  });

  it("a draft the list already shows (saved, e.g. a Save whose answer was lost) is dropped quietly", () => {
    const r = reconcileDrafts(d0(), list([row("PREOP", "pain")], [row("JDOE", "s2")])); // KIM gone = removed
    expect(r.drafts.size).toBe(0);
    expect(r.stale).toEqual([]);
  });

  it("a row someone else moved or removed drops its draft and is marked; a moved row gone is marked too", () => {
    const r = reconcileDrafts(d0(), list([row("PREOP", "orc")], [row("KIM", "s3")])); // JDOE gone
    expect(r.drafts.size).toBe(0);
    expect(r.stale.sort()).toEqual([draftKey("code", "PREOP"), draftKey("name", "JDOE"), draftKey("name", "KIM")].sort());
  });

  it("a row that turned into a conflict (two people) drops its draft and is marked", () => {
    const r = reconcileDrafts(d0(), list([row("PREOP", "pre")], [row("KIM", "s9"), row("JDOE", null, { conflict: true })]));
    expect([...r.drafts.keys()].sort()).toEqual([draftKey("code", "PREOP"), draftKey("name", "KIM")].sort());
    expect(r.stale).toEqual([draftKey("name", "JDOE")]);
  });

  it("a draft for a new text (expect: no one) stays while the text is still no one's", () => {
    let d: Drafts = new Map();
    d = draftAfterPick(d, "code", row("CALL*", null), "call");
    expect(reconcileDrafts(d, list([row("CALL*", null)], [])).drafts.size).toBe(1);
    expect(reconcileDrafts(d, list([row("CALL*", "orc")], [])).stale).toEqual([draftKey("code", "CALL*")]);
  });
});

describe("card #1020 review #7304: every close reports every text a Save took or may have taken", () => {
  const X = { kind: "name" as const, normalized: "X" };
  const Y = { kind: "code" as const, normalized: "Y" };
  const keys = (l: SaveLedger) => l.report().map((t) => draftKey(t.kind, t.normalized)).sort();

  it("Save X's answer is lost, the reload shows X saved and drops its draft, Save Y succeeds: the close reports X and Y", () => {
    const l = new SaveLedger();
    let d: Drafts = draftAfterPick(new Map(), "name", row("X", "s1"), "s2");
    l.settle(l.start([X]), "unknown");
    d = reconcileDrafts(d, list([], [row("X", "s2")])).drafts;
    expect(d.size).toBe(0);
    d = draftAfterPick(d, "code", row("Y", null), "d");
    l.settle(l.start([Y]), "saved");
    expect(keys(l)).toEqual(["code|Y", "name|X"]);
  });

  it("Escape while a Save is on its way reports that batch", () => {
    const l = new SaveLedger();
    l.start([X, Y]);
    expect(keys(l)).toEqual(["code|Y", "name|X"]);
  });

  it("a refused Save after a taken one keeps the taken one; a refused Save alone reports nothing", () => {
    const l = new SaveLedger();
    l.settle(l.start([X]), "refused");
    expect(l.report()).toEqual([]);
    l.settle(l.start([X]), "saved");
    l.settle(l.start([X, Y]), "refused");
    expect(keys(l)).toEqual(["name|X"]);
  });

  it("a late or repeated settle changes nothing", () => {
    const l = new SaveLedger();
    const t = l.start([X]);
    l.settle(t, "saved");
    l.settle(t, "refused");
    expect(keys(l)).toEqual(["name|X"]);
    l.settle(99, "saved");
    expect(keys(l)).toEqual(["name|X"]);
  });
});

describe("card #1020 review #7307: every close also reports rows someone else changed meanwhile", () => {
  const keys = (l: SaveLedger) => l.report().map((t) => draftKey(t.kind, t.normalized)).sort();
  // The Merge dialog holds its own choices: VISITOR → s9 (X) and ANN B → s3 (Y).
  const parent = () => ({ codes: {}, names: { VISITOR: "s9", "ANN B": "s3" }, columns: {} as Record<string, unknown> });
  const X = { kind: "name" as const, normalized: "VISITOR" };
  const Y = { kind: "name" as const, normalized: "ANN B" };
  const first = list([], [row("Visitor", "s1"), row("Ann B", "s1")]);
  const afterOther = list([], [row("Visitor", "s5"), row("Ann B", "s1")]); // another tab moved X to s5

  it("409 → Save Y: the close reports X (changed elsewhere) and Y (saved); the parent forgets both choices", () => {
    const l = new SaveLedger();
    l.seen(first);
    l.settle(l.start([X, Y]), "refused"); // 409 naming X
    l.changedElsewhere([X]);
    l.seen(afterOther);
    l.settle(l.start([Y]), "saved");
    expect(keys(l)).toEqual(["name|ANN B", "name|VISITOR"]);
    expect(forgetChangedPairings(parent(), null, l.report()).names).toEqual({});
  });

  it("409 → Cancel: the close reports X; the parent forgets X's choice and keeps Y's", () => {
    const l = new SaveLedger();
    l.seen(first);
    l.settle(l.start([X, Y]), "refused");
    l.changedElsewhere([X]);
    l.seen(afterOther);
    expect(keys(l)).toEqual(["name|VISITOR"]);
    expect(forgetChangedPairings(parent(), null, l.report()).names).toEqual({ "ANN B": "s3" });
  });

  it("409 whose reload fails: the 409's rows are reported anyway", () => {
    const l = new SaveLedger();
    l.seen(first);
    l.settle(l.start([X, Y]), "refused");
    l.changedElsewhere([X]);
    expect(keys(l)).toEqual(["name|VISITOR"]);
  });

  it("a reload shows a row moved, gone, new, or held by two people: each is reported; unchanged rows are not", () => {
    const l = new SaveLedger();
    l.seen(list([row("PREOP", "pre"), row("EVE", "e")], [row("Kim", "s9"), row("Jo", "s2"), row("Al", "s4")]));
    expect(l.report()).toEqual([]); // the first load is the baseline
    l.seen(list([row("PREOP", "orc"), row("EVE", "e"), row("NEW", "n")], [row("Jo", null, { conflict: true }), row("Al", "s4")]));
    expect(keys(l)).toEqual(["code|NEW", "code|PREOP", "name|JO", "name|KIM"]);
  });

  it("a row moved and moved back between loads is still reported (compared load to load)", () => {
    const l = new SaveLedger();
    l.seen(list([], [row("Kim", "s9")]));
    l.seen(list([], [row("Kim", "s3")]));
    l.seen(list([], [row("Kim", "s9")]));
    expect(keys(l)).toEqual(["name|KIM"]);
  });

  it("a refused Save never clears a text changed elsewhere", () => {
    const l = new SaveLedger();
    l.changedElsewhere([X]);
    l.settle(l.start([X]), "refused");
    expect(keys(l)).toEqual(["name|VISITOR"]);
  });
});

describe("card #1023 (review #7311): a Save's reply is settled only after its body is read", () => {
  const keys = (l: SaveLedger) => l.report().map((t) => draftKey(t.kind, t.normalized)).sort();
  const X = { kind: "name" as const, normalized: "VISITOR" };
  const Y = { kind: "name" as const, normalized: "ANN B" };
  const REFUSED = [400, 403, 404, 405, 409];
  /** A reply whose body arrives when `send` is called (headers first, body later). */
  const slowReply = (status: number) => {
    let send!: (b: unknown) => void;
    const body = new Promise<unknown>((r) => { send = r; });
    return { res: { ok: status >= 200 && status < 300, status, json: () => body }, send };
  };

  it("Cancel while a 409's body is still arriving reports the whole batch; afterwards, the 409's rows stay", async () => {
    const l = new SaveLedger();
    const t = l.start([X, Y]);
    const { res, send } = slowReply(409);
    const settled = settleReply(l, t, res, REFUSED);
    await Promise.resolve();
    expect(keys(l)).toEqual(["name|ANN B", "name|VISITOR"]); // the close in this moment
    send({ error: "stale", stale: [{ kind: "name", normalized: "VISITOR" }] });
    const out = await settled;
    expect(out.stale).toEqual([X]);
    expect(keys(l)).toEqual(["name|VISITOR"]);
  });

  it("a 200 settles as saved, other refusals as refused, anything else as maybe saved", async () => {
    for (const [status, want] of [[200, ["name|VISITOR"]], [400, []], [404, []], [500, ["name|VISITOR"]]] as const) {
      const l = new SaveLedger();
      const t = l.start([X]);
      const { res, send } = slowReply(status);
      const p = settleReply(l, t, res, REFUSED);
      send({});
      await p;
      expect(keys(l), String(status)).toEqual(want);
    }
  });

  it("card #1024 (review #7316 W): a refusal whose body can't be read is not known to be a refusal: the batch is kept", async () => {
    for (const status of REFUSED) {
      const l = new SaveLedger();
      const bad = await settleReply(l, l.start([X]), { ok: false, status, json: () => Promise.reject(new Error("cut off")) }, REFUSED);
      expect(bad.body, String(status)).toBeNull();
      expect(bad.stale).toEqual([]);
      expect(keys(l), String(status)).toEqual(["name|VISITOR"]);
    }
    // a refusal that reads (even an empty object) is a refusal
    const l = new SaveLedger();
    const t = l.start([X]);
    await settleReply(l, t, { ok: false, status: 409, json: async () => ({}) }, REFUSED);
    expect(l.report()).toEqual([]);
    // a body that is not an object (null, text) is unreadable too
    for (const junk of [null, "stale", 42]) {
      const l3 = new SaveLedger();
      await settleReply(l3, l3.start([X]), { ok: false, status: 409, json: async () => junk }, REFUSED);
      expect(keys(l3), String(junk)).toEqual(["name|VISITOR"]);
    }
  });

  it("a 409's malformed rows are ignored; stale rows only from a 409", async () => {
    const l = new SaveLedger();
    const odd = await settleReply(l, l.start([Y]), { ok: false, status: 409, json: async () => ({ stale: [null, { kind: "x", normalized: "Q" }, { kind: "code", normalized: 7 }, { kind: "code", normalized: "PREOP" }] }) }, REFUSED);
    expect(odd.stale).toEqual([{ kind: "code", normalized: "PREOP" }]);
    const l2 = new SaveLedger();
    const not409 = await settleReply(l2, l2.start([X]), { ok: false, status: 400, json: async () => ({ stale: [{ kind: "name", normalized: "VISITOR" }] }) }, REFUSED);
    expect(not409.stale).toEqual([]);
    expect(l2.report()).toEqual([]);
  });
});
