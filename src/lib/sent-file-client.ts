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
