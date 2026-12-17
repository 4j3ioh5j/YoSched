/**
 * Card #1029 S2: the Merge with a file dialog's side of "Send to YoSched" (no server imports: it runs in the
 * browser). The dialog reads what the person's spreadsheet sent (GET /api/schedule/merge/sent-file?meta=1),
 * shows it, and on "Use it" turns the bytes into the same File a hand-picked file is. The bytes are used only
 * when they are the file the line showed: their sha256 must equal the server's header AND the shown sha256.
 */

import { formatClock, wallClock } from "./time-zone";

export const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export type SentMeta = { name: string; size: number; sha256: string; sentAt: string; expiresAt: string };

/** The meta reply, or null (nothing waiting, an error, an older server, or a malformed answer). */
export function parseSentMeta(ok: boolean, b: unknown): SentMeta | null {
  if (!ok || !b || typeof b !== "object") return null;
  const m = b as Record<string, unknown>;
  if (typeof m.name !== "string" || !m.name || typeof m.size !== "number" || typeof m.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(m.sha256)
    || typeof m.sentAt !== "string" || typeof m.expiresAt !== "string") return null;
  return { name: m.name, size: m.size, sha256: m.sha256, sentAt: m.sentAt, expiresAt: m.expiresAt };
}

export async function sha256HexOf(buf: ArrayBuffer): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

export type SentLoad =
  | { kind: "file"; file: File }
  /** The server holds a newer workbook than the line showed: nothing is picked; the line is read again. */
  | { kind: "changed" }
  /** `gone`: nothing is waiting any more (expired, replaced by nothing, connector off): the line goes. */
  | { kind: "error"; message: string; gone: boolean };

/** The bytes reply for the line that showed `shown`. */
export async function loadSentFile(r: Response, shown: SentMeta): Promise<SentLoad> {
  if (!r.ok) {
    const b = await r.json().catch(() => null) as { error?: unknown } | null;
    const message = typeof b?.error === "string" ? b.error : `The server answered ${r.status}.`;
    return { kind: "error", message, gone: r.status === 404 || r.status === 403 };
  }
  const header = r.headers.get("x-yosched-sha256");
  const buf = await r.arrayBuffer();
  const got = await sha256HexOf(buf);
  if (!header || got !== header) return { kind: "error", message: "The workbook did not arrive whole. Choose Use it again.", gone: false };
  if (got !== shown.sha256) return { kind: "changed" };
  let name = shown.name;
  const raw = r.headers.get("x-yosched-file-name");
  if (raw) {
    try { name = decodeURIComponent(raw) || shown.name; } catch { /* the shown name stays: it named these same bytes */ }
  }
  return { kind: "file", file: new File([buf], name, { type: XLSX_TYPE }) };
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Dec 17, 06:52 PST": when it was sent, 24-hour, in the app's time zone (card #320). */
export function sentWhen(sentAt: string, zone: string): string {
  const t = new Date(sentAt);
  if (Number.isNaN(t.getTime())) return "";
  return `${MON[wallClock(t, zone).month - 1]} ${wallClock(t, zone).day}, ${formatClock(t, zone)}`;
}

export const SENT_META_URL = "/api/schedule/merge/sent-file?meta=1";
export const SENT_BYTES_URL = "/api/schedule/merge/sent-file";

/** What the controller drives in the dialog (React's state setters: stable, safe to keep). */
export type SentUi = {
  setSent: (m: SentMeta | null) => void;
  setBusy: (b: boolean) => void;
  notice: (text: string) => void;
  error: (text: string | null) => void;
};

/** Card #1029 S2 (review #7370: testable without rendering): the dialog's reads of the sent workbook. One
 *  sequence for meta and bytes: `read`, `take`, `cancel` (a hand-picked file, close) and `dispose` (the
 *  dialog unmounted) each end the read on its way; an answer is used only while its own read is the newest.
 *  So a late answer never draws an old line, and `take` hands the File to `pick` (the hand picker's own
 *  pickFile, so every merge step runs unchanged code) synchronously, only while it is still the newest. */
export function sentController(fetchFn: (url: string, init?: RequestInit) => Promise<Response>, ui: SentUi) {
  let seq = 0;
  let disposed = false;
  const current = (my: number) => my === seq && !disposed;
  async function read(): Promise<void> {
    const my = ++seq;
    ui.setBusy(false);
    try {
      const r = await fetchFn(SENT_META_URL, { cache: "no-store" });
      const b = await r.json().catch(() => null);
      if (!current(my)) return;
      ui.setSent(parseSentMeta(r.ok, b));
    } catch {
      if (current(my)) ui.setSent(null); // the line is only an offer: the hand picker still works
    }
  }
  async function take(shown: SentMeta, pick: (file: File) => void): Promise<void> {
    const my = ++seq;
    ui.setBusy(true);
    ui.error(null);
    try {
      const r = await fetchFn(SENT_BYTES_URL, { cache: "no-store" });
      const got = await loadSentFile(r, shown);
      if (!current(my)) return;
      ui.setBusy(false);
      // Review #7377: `pick` runs here, in the same step as the check above, never in a later .then: a hand
      // pick or close queued after the check cannot come between them.
      if (got.kind === "file") return pick(got.file);
      if (got.kind === "changed") {
        ui.notice("A newer workbook arrived from your spreadsheet. Check the name and choose Use it again.");
        void read();
        return;
      }
      if (got.gone) ui.setSent(null);
      ui.error(got.message);
      return;
    } catch (e) {
      if (!current(my)) return;
      ui.setBusy(false);
      ui.error(e instanceof Error ? e.message : "Could not load the workbook sent from your spreadsheet.");
    }
  }
  /** A hand-picked file or close: whatever read is on its way is dropped. */
  function cancel(): void {
    seq++;
    if (!disposed) ui.setBusy(false);
  }
  /** The dialog mounted (again, under React's development double mount): reads count, and the line is read. */
  function open(): Promise<void> {
    disposed = false;
    return read();
  }
  /** The dialog unmounted: nothing is set any more. */
  function dispose(): void {
    disposed = true;
    seq++;
  }
  return { open, read, take, cancel, dispose };
}
