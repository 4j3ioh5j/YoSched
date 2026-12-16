/**
 * Card #993 P3a: "Show on schedule" compares the file and shows its changes on the schedule in one
 * go. It stops for what the file asks first: a date column to choose, or nothing compared, must be
 * answered; an unread column, code or name may be left out on purpose ("Show on schedule without
 * these", review #7064). A stage reply is acted on (jump, close) only while it is the newest; the
 * changes it stored are read again either way. A retry after a lost reply reuses its stage key, so
 * the server returns the same stored changes; a received reply or a change of input makes a new one.
 */

export type Answers = {
  codes: Readonly<Record<string, string>>;
  names: Readonly<Record<string, string>>;
  dateCols: Readonly<Record<string, number>>;
};
/** What a review asks (older servers omit codes, names and compared). */
export type Asked = {
  compared?: boolean;
  headers: readonly { sheet: string; dateCols: readonly number[] }[];
  unmatched: readonly { header: string }[];
  unknownCodes?: readonly { normalized: string }[];
  unknownNames?: readonly { normalized: string }[];
  /** Card #1021: date columns the server took from the file's memory, by sheet. */
  resolvedDateCols?: Readonly<Record<string, number>>;
};
export type Need = { dateColumns: number; nothingCompared: boolean; columns: number; codes: number; names: number };

export function needsAnswer(rv: Asked, a: Answers): Need {
  // The headers keep every date column after a choice (review #7064): a sheet is answered when its
  // chosen column is one of them, as the server reads it.
  // Card #1021: a sheet whose date column the server took from the file's memory is answered too.
  const chosen = (sheet: string) => (Object.prototype.hasOwnProperty.call(a.dateCols, sheet) ? a.dateCols[sheet] : rv.resolvedDateCols?.[sheet]);
  const dateColumns = rv.headers.filter((h) => h.dateCols.length > 1 && !h.dateCols.includes(chosen(h.sheet) as number)).length;
  return {
    dateColumns,
    nothingCompared: rv.compared === false,
    columns: new Set(rv.unmatched.map((u) => u.header)).size,
    codes: (rv.unknownCodes ?? []).filter((u) => !a.codes[u.normalized]).length,
    names: (rv.unknownNames ?? []).filter((u) => !a.names[u.normalized]).length,
  };
}
export const mustAnswer = (n: Need) => n.dateColumns > 0 || n.nothingCompared;
export const mayLeave = (n: Need) => n.columns + n.codes + n.names;
/** May the changes be shown now? `leave`: the user chose to leave the unread ones out. */
export const mayStage = (n: Need, leave: boolean) => !mustAnswer(n) && (mayLeave(n) === 0 || leave);

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
export function needText(n: Need): string {
  if (n.dateColumns > 0) return `Choose the date column of ${n.dateColumns === 1 ? "the sheet" : `${n.dateColumns} sheets`} above, then show the changes on the schedule.`;
  if (n.nothingCompared) return "Nothing was compared: no date in the file falls in the months chosen. Choose other months or the file's date column.";
  const parts = [n.columns ? count(n.columns, "column") : "", n.codes ? count(n.codes, "code") : "", n.names ? count(n.names, "name") : ""].filter(Boolean);
  if (parts.length === 0) return "";
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  return `${list} above ${parts.length === 1 && /^1 /.test(list) ? "is" : "are"} not read yet: choose what each is, or show the changes on the schedule without them.`;
}

export type FirstChange = { date: string; staffId: string };
/** The stage reply's first change (an older server sends none). */
export function parseFirst(v: unknown): FirstChange | null {
  if (!v || typeof v !== "object") return null;
  const { date, staffId } = v as { date?: unknown; staffId?: unknown };
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  if (typeof staffId !== "string" || staffId === "") return null;
  return { date, staffId };
}

export type StageReply = { kind: "ok"; body: unknown } | { kind: "refused"; status: number } | { kind: "lost" };
/** What the dialog does with a stage reply; `current`: no input changed since it was sent. */
export function afterStage(reply: StageReply, current: boolean, then: "close" | "stay") {
  if (reply.kind === "ok") {
    return {
      refresh: true, // stored whatever happened since: the schedule reads them again
      first: current ? parseFirst((reply.body as { first?: unknown } | null)?.first) : null,
      close: current && then === "close",
      spendKey: current, // a stale reply's input change already made a new key
      invalidate: false,
    };
  }
  // Refused: nothing was stored, the key stays. Lost: it may have been stored, the key stays so a
  // retry replays it.
  return { refresh: false, first: null, close: false, spendKey: false, invalidate: reply.kind === "refused" && current && reply.status === 409 };
}

/** One stage key per input: made when first sent, kept for a retry, reset by a received reply or a change. */
export function makeStageKeys(newId: () => string) {
  let k = "";
  return {
    take() { if (!k) k = newId(); return k; },
    reset() { k = ""; },
  };
}

/** Card #993 P5-3 (review #7168 W4): did this Show record where the file already agrees? A server
 *  before P5-1 sends no `agreed`; with Apply gone, the dialog then says so. */
export function agreedRecorded(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const a = (body as { agreed?: unknown }).agreed;
  return typeof a === "number" && Number.isFinite(a);
}

/** Card #993 P5-3: what opening the dialog's More ▾ reads. The review (File details, Downloads not
 *  marked as saved, and whether anything was compared) and the merged file's count, each only with a
 *  file and its months chosen, and never again while held or on its way. */
export function moreMenuReads(s: {
  file: boolean; idReady: boolean; rangeStart: string; rangeEnd: string; long: boolean;
  review: boolean; busy: boolean; preview: boolean; previewing: boolean;
}): { review: boolean; preview: boolean } {
  const ready = s.file && s.idReady && s.rangeStart !== "" && s.rangeEnd !== "" && !s.long;
  return { review: ready && !s.review && !s.busy, preview: ready && !s.preview && !s.previewing };
}
