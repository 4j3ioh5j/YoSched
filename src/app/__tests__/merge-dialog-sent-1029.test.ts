import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { sentController, SENT_BYTES_URL, SENT_META_URL, type SentMeta } from "@/lib/sent-file-client";

// Card #1029 S2: the Merge with a file dialog offers the workbook the person's spreadsheet sent. Review #7370:
// the late-answer cases are driven through the dialog's own controller (sentController) with answers held
// back and released in the hostile order, not read from the source. The source checks below only pin the
// dialog's wiring to it: the File goes to the hand picker's pickFile; a hand pick and close cancel; unmount
// disposes.

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const A = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
const B = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 7, 8, 9, 10]);
const metaOf = (b: Uint8Array, name: string): SentMeta => ({ name, size: b.length, sha256: sha(b), sentAt: "2026-12-17T06:00:00.000Z", expiresAt: "2026-12-18T06:00:00.000Z" });
const metaReply = (m: SentMeta | null) => new Response(JSON.stringify(m ?? { none: true }), { headers: { "content-type": "application/json" } });
const bytesReply = (b: Uint8Array, name: string) => new Response(b as Uint8Array<ArrayBuffer>, { headers: { "x-yosched-sha256": sha(b), "x-yosched-file-name": encodeURIComponent(name) } });

/** A fetch whose answers are released by the test, in any order. */
function heldFetch() {
  const calls: { url: string; release: (r: Response) => void; fail: (e: Error) => void }[] = [];
  const fetchFn = (url: string) => new Promise<Response>((resolve, reject) => { calls.push({ url, release: resolve, fail: reject }); });
  return { fetchFn, calls };
}
function ui() {
  const log = { sent: [] as (SentMeta | null)[], busy: [] as boolean[], notices: [] as string[], errors: [] as (string | null)[] };
  return { log, ui: { setSent: (m: SentMeta | null) => { log.sent.push(m); }, setBusy: (b: boolean) => { log.busy.push(b); }, notice: (t: string) => { log.notices.push(t); }, error: (t: string | null) => { log.errors.push(t); } } };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
/** Use it as the dialog runs it: the File goes to `pick` (pickFile); resolves to what was picked, or null. */
async function takeVia(c: ReturnType<typeof sentController>, m: SentMeta): Promise<File | null> {
  let picked: File | null = null;
  await c.take(m, (f) => { picked = f; });
  return picked;
}

describe("card #1029 S2: the dialog's sent-workbook reads (interaction)", () => {
  it("open draws the line from the meta answer; Use it resolves to the File the line showed", async () => {
    const f = heldFetch();
    const u = ui();
    const c = sentController(f.fetchFn, u.ui);
    const opened = c.open();
    expect(f.calls[0].url).toBe(SENT_META_URL);
    f.calls[0].release(metaReply(metaOf(A, "Rota.xlsx")));
    await opened;
    expect(u.log.sent.at(-1)).toMatchObject({ name: "Rota.xlsx", sha256: sha(A) });
    const took = takeVia(c, metaOf(A, "Rota.xlsx"));
    expect(f.calls[1].url).toBe(SENT_BYTES_URL);
    expect(u.log.busy.at(-1)).toBe(true);
    f.calls[1].release(bytesReply(A, "Rota.xlsx"));
    const file = await took;
    expect(file?.name).toBe("Rota.xlsx");
    expect(new Uint8Array(await file!.arrayBuffer())).toEqual(A);
    expect(u.log.busy.at(-1)).toBe(false);
  });

  it("a Use it answer arriving after a hand-picked file (cancel) picks nothing and touches nothing", async () => {
    const f = heldFetch();
    const u = ui();
    const c = sentController(f.fetchFn, u.ui);
    const took = takeVia(c, metaOf(A, "Rota.xlsx"));
    c.cancel(); // pickFile of a hand-chosen file
    const before = JSON.stringify(u.log);
    f.calls[0].release(bytesReply(A, "Rota.xlsx"));
    expect(await took).toBeNull();
    expect(JSON.stringify(u.log)).toBe(before);
  });

  it("answers arriving after close or unmount pick nothing and set nothing", async () => {
    const f = heldFetch();
    const u = ui();
    const c = sentController(f.fetchFn, u.ui);
    const opened = c.open();
    const took = takeVia(c, metaOf(A, "Rota.xlsx"));
    c.cancel(); // close
    c.dispose(); // unmount
    const before = JSON.stringify(u.log);
    f.calls[0].release(metaReply(metaOf(B, "Newer.xlsx")));
    f.calls[1].release(bytesReply(A, "Rota.xlsx"));
    await opened;
    expect(await took).toBeNull();
    expect(JSON.stringify(u.log)).toBe(before);
  });

  it("review #7377: a cancel queued right after the controller's last check never lets the File be picked after it", async () => {
    // The old take() resolved a File and the dialog picked it in a later .then: a hand pick or close queued
    // between the two still let pickFile run. setBusy(false) runs just after the check, so the cancel is
    // queued from there, 0..5 microtasks later: a pick may come before the cancel, never after it.
    for (let k = 0; k <= 5; k++) {
      const f = heldFetch();
      const order: string[] = [];
      let cancelled: Promise<void> | null = null;
      const c = sentController(f.fetchFn, {
        ...ui().ui,
        setBusy: (b) => {
          if (b || cancelled) return; // only the check's own setBusy(false); cancel() calls it too
          let p: Promise<void> = Promise.resolve();
          for (let i = 0; i < k; i++) p = p.then(() => undefined);
          cancelled = p.then(() => { c.cancel(); order.push("cancel"); });
        },
      });
      const took = c.take(metaOf(A, "Rota.xlsx"), () => { order.push("pick"); });
      f.calls[0].release(bytesReply(A, "Rota.xlsx"));
      await took;
      await cancelled;
      await tick();
      expect(order).toContain("cancel");
      expect({ k, after: order.slice(order.indexOf("cancel")) }).toEqual({ k, after: ["cancel"] });
    }
  });

  it("an older meta answer arriving after a newer read never draws the old line", async () => {
    const f = heldFetch();
    const u = ui();
    const c = sentController(f.fetchFn, u.ui);
    const first = c.read();
    const second = c.read();
    f.calls[1].release(metaReply(metaOf(B, "Newer.xlsx")));
    await second;
    f.calls[0].release(metaReply(metaOf(A, "Old.xlsx")));
    await first;
    expect(u.log.sent.map((m) => m?.name)).toEqual(["Newer.xlsx"]);
  });

  it("a Use it whose answer arrives after a newer read (Use it pressed, then the line re-read) picks nothing", async () => {
    const f = heldFetch();
    const u = ui();
    const c = sentController(f.fetchFn, u.ui);
    const took = takeVia(c, metaOf(A, "Rota.xlsx"));
    const reread = c.read();
    f.calls[1].release(metaReply(metaOf(A, "Rota.xlsx")));
    await reread;
    f.calls[0].release(bytesReply(A, "Rota.xlsx"));
    expect(await took).toBeNull();
  });

  it("the server holds a newer workbook than the line showed: nothing picked, the person told, the line read again", async () => {
    const f = heldFetch();
    const u = ui();
    const c = sentController(f.fetchFn, u.ui);
    const took = takeVia(c, metaOf(A, "Rota.xlsx"));
    f.calls[0].release(bytesReply(B, "Newer.xlsx"));
    expect(await took).toBeNull();
    expect(u.log.notices.at(-1)).toMatch(/A newer workbook arrived/);
    await tick();
    expect(f.calls[1].url).toBe(SENT_META_URL);
    f.calls[1].release(metaReply(metaOf(B, "Newer.xlsx")));
    await tick();
    expect(u.log.sent.at(-1)?.name).toBe("Newer.xlsx");
  });

  it("an expired workbook (404): the line goes and the server's text is shown; a network error keeps the line", async () => {
    const f = heldFetch();
    const u = ui();
    const c = sentController(f.fetchFn, u.ui);
    const took = takeVia(c, metaOf(A, "Rota.xlsx"));
    f.calls[0].release(new Response(JSON.stringify({ error: "Nothing sent from your spreadsheet is waiting" }), { status: 404 }));
    expect(await took).toBeNull();
    expect(u.log.sent.at(-1)).toBeNull();
    expect(u.log.errors.at(-1)).toMatch(/Nothing sent/);
    const n = u.log.sent.length;
    const again = takeVia(c, metaOf(A, "Rota.xlsx"));
    f.calls[1].fail(new Error("offline"));
    expect(await again).toBeNull();
    expect(u.log.sent.length).toBe(n);
    expect(u.log.errors.at(-1)).toBe("offline");
    expect(u.log.busy.at(-1)).toBe(false);
  });

  it("a development double mount (dispose, then open again) still draws the line", async () => {
    const f = heldFetch();
    const u = ui();
    const c = sentController(f.fetchFn, u.ui);
    const first = c.open();
    c.dispose();
    const second = c.open();
    f.calls[0].release(metaReply(metaOf(A, "Old.xlsx")));
    f.calls[1].release(metaReply(metaOf(A, "Rota.xlsx")));
    await Promise.all([first, second]);
    expect(u.log.sent.map((m) => m?.name)).toEqual(["Rota.xlsx"]);
  });
});

const src = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
const body = (start: string, end: string) => {
  const i = src.indexOf(start);
  if (i < 0) throw new Error(`start marker not found: ${start}`);
  const j = src.indexOf(end, i);
  if (j < 0) throw new Error(`end marker not found after ${start}: ${JSON.stringify(end)}`);
  return src.slice(i, j);
};

describe("card #1029 S2: the dialog's wiring to the controller", () => {
  it("Use it hands the File to pickFile, the hand picker's own path, inside the controller's own check", () => {
    expect(src).toMatch(/<button type="button" data-merge-sent-use[^>]*onClick=\{\(\) => void sentCtl\.take\(sent, pickFile\)\}/);
    expect(src).not.toMatch(/sentCtl\.take\([^)]*\)\.then/);
  });
  it("a hand-picked file and close cancel a read on its way; mount opens, unmount disposes", () => {
    expect(body("function pickFile(", "\n  }\n")).toMatch(/sentCtl\.cancel\(\)/);
    expect(body("const close = ", ";\n")).toMatch(/sentCtl\.cancel\(\)/);
    expect(src).toMatch(/useEffect\(\(\) => \{ void sentCtl\.open\(\); return \(\) => sentCtl\.dispose\(\); \}, \[sentCtl\]\);/);
  });
  it("the controller is made once, holding only React's state setters", () => {
    expect(src).toMatch(/const \[sentCtl\] = useState\(\(\) => sentController\(\(url, init\) => fetch\(url, init\), \{ setSent, setBusy: setSentBusy, notice: setNotice, error: setError \}\)\);/);
  });
});
