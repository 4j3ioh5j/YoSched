/**
 * Card #993 P2: the name a merged file gets by itself, and which file YoSched already knows an
 * upload to be. Pure: no database, no React, so the server route and the dialog's fallback (an
 * older server that does not answer with an identity) read a file the same way.
 *
 * Recognition, in this order: the export whose YoSched stamp the workbook carries (card #1030 S3),
 * YoSched's own merged download (its recorded file name), the same
 * bytes merged or shown before, then a file of the same name. Nothing is guessed: two known files
 * whose names differ only in case leave the upload a new file.
 */

/** The longest file name Settings › File merge accepts (merge-store.ts uses the same). */
export const FILE_NAME_MAX = 80;
export const DEFAULT_FILE_NAME_PATTERN = "{original} merged {date}";
export const AUTO_NAME_FALLBACK = "Unnamed file";

const EXT = /\.[^.\s]{1,10}$/;
/** A browser's " (1)" on a second download of the same name (a year in brackets stays). */
const COPY_MARK = /(?:^|\s+)\(\d{1,3}\)$/;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The upload's name with a browser's " (n)" before the extension removed. */
export function withoutCopyMark(name: string): string {
  const ext = EXT.exec(name)?.[0] ?? "";
  const stem = ext ? name.slice(0, -ext.length) : name;
  return stem.replace(COPY_MARK, "") + ext;
}

/** The base YoSched's merged download was made from, when `stem` fits the pattern exactly
 *  (`{date}` as YYYY-MM-DD, a real month and day); otherwise null. */
function unpattern(stem: string, pattern: string): string | null {
  if (!pattern.includes("{original}") || !pattern.includes("{date}")) return null;
  const re = new RegExp(`^${escape(pattern.trim()).replace("\\{original\\}", "(.+?)").replace("\\{date\\}", "(\\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01]))")}$`);
  // Only the first {original} and {date} are captured; a pattern repeating one stays unmatched.
  if (/\\\{(original|date)\\\}/.test(re.source)) return null;
  const m = re.exec(stem);
  if (!m) return null;
  const origFirst = pattern.indexOf("{original}") < pattern.indexOf("{date}");
  return origFirst ? m[1] : m[2];
}

const tidy = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();

/** The name a file gets by itself: its file name without the extension, a browser's copy mark
 *  or YoSched's own merged-download wording; at most FILE_NAME_MAX characters; never empty. */
export function autoFileName(uploadName: string, pattern: string): string {
  const ext = EXT.exec(uploadName)?.[0] ?? "";
  let stem = tidy(ext ? uploadName.slice(0, -ext.length) : uploadName).replace(COPY_MARK, "");
  const orig = unpattern(stem, pattern);
  if (orig !== null) stem = orig;
  const name = tidy(stem).slice(0, FILE_NAME_MAX).trim();
  return name || AUTO_NAME_FALLBACK;
}

export type FileIdentity =
  /** `range` (card #1018 L1): the download's dates, for the dialog's Export file line; absent from an older server. */
  | { kind: "export"; fileId: string; name: string; exportedAt: string; exportFileName: string; range?: { start: string; end: string } }
  | { kind: "same"; fileId: string; name: string }
  | { kind: "name"; fileId: string; name: string }
  | { kind: "new"; name: string };

export type RecognizeInput = {
  uploadName: string;
  autoName: string;
  /** Card #1030 S3: the kept export whose YoSched stamp the upload carries (its file still kept).
   *  The strongest signal: the stamp survives a renamed file, a name alone does not. */
  stamped?: { fileId: string; fileName: string; exportedAt: Date; fileLabel: string; range?: { start: string; end: string } } | null;
  /** Kept merged downloads whose recorded name may be this upload's (with its file's name). */
  exports: readonly { fileId: string; fileName: string; exportedAt: Date; fileLabel: string; range?: { start: string; end: string } }[];
  /** Earlier merges and shown uploads of the same bytes that kept a file. */
  hashed: readonly { fileId: string; fileLabel: string; at: Date }[];
  files: readonly { id: string; name: string }[];
};

const newest = <T>(rows: readonly T[], when: (r: T) => Date): T | null =>
  rows.reduce<T | null>((best, r) => (best === null || when(r) > when(best) ? r : best), null);

export function recognizeFile(a: RecognizeInput): FileIdentity {
  const st = a.stamped;
  if (st) return { kind: "export", fileId: st.fileId, name: st.fileLabel, exportedAt: st.exportedAt.toISOString(), exportFileName: st.fileName, ...(st.range ? { range: st.range } : {}) };
  const plain = withoutCopyMark(a.uploadName);
  // Review #7034: downloads of two different files can share a name; then the name proves nothing.
  const named = a.exports.filter((e) => e.fileName === a.uploadName || e.fileName === plain);
  const exp = new Set(named.map((e) => e.fileId)).size === 1 ? newest(named, (e) => e.exportedAt) : null;
  if (exp) return { kind: "export", fileId: exp.fileId, name: exp.fileLabel, exportedAt: exp.exportedAt.toISOString(), exportFileName: exp.fileName, ...(exp.range ? { range: exp.range } : {}) };
  const same = newest(a.hashed, (h) => h.at);
  if (same) return { kind: "same", fileId: same.fileId, name: same.fileLabel };
  const exact = a.files.find((f) => f.name === a.autoName);
  if (exact) return { kind: "name", fileId: exact.id, name: exact.name };
  const folded = a.files.filter((f) => f.name.toLowerCase() === a.autoName.toLowerCase());
  if (folded.length === 1) return { kind: "name", fileId: folded[0].id, name: folded[0].name };
  return { kind: "new", name: a.autoName };
}

const text = (v: unknown): v is string => typeof v === "string" && v !== "";
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The server's `identity`, only when it is one this browser knows how to use; otherwise null (the
 *  dialog then reads the file itself, as for a server that sends none). */
export function parseIdentity(v: unknown): FileIdentity | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (!text(o.name)) return null;
  if (o.kind === "new") return { kind: "new", name: o.name };
  if (!text(o.fileId)) return null;
  if (o.kind === "same" || o.kind === "name") return { kind: o.kind, fileId: o.fileId, name: o.name };
  if (o.kind === "export" && text(o.exportedAt) && text(o.exportFileName)) {
    const r = o.range as Record<string, unknown> | null | undefined;
    const range = r && typeof r === "object" && ISO_DAY.test(String(r.start)) && ISO_DAY.test(String(r.end)) ? { start: String(r.start), end: String(r.end) } : null;
    return { kind: "export", fileId: o.fileId, name: o.name, exportedAt: o.exportedAt, exportFileName: o.exportFileName, ...(range ? { range } : {}) };
  }
  return null;
}

/** A file chosen under Change ("user"), or the file a Show on the schedule or Apply just made ("made"). */
export type FileChoice = { fileId: string; name: string; by: "user" | "made" };

/** The dialog's "File in YoSched" line: the file's name and one note saying how it was known. */
export function identityLine(
  a: { auto: FileIdentity | null; choice: FileChoice | null; files: readonly { id: string; name: string }[]; autoName: string },
  when: (iso: string) => string,
): { name: string; note: string } {
  const c = a.choice;
  if (c?.by === "made") return { name: c.name, note: "added to YoSched" };
  if (c && c.fileId) return { name: a.files.find((f) => f.id === c.fileId)?.name ?? c.name, note: "chosen by you" };
  // Review #7042 nit: the box prefilled with the file's own name (or emptied) is still named after the file.
  if (c) return c.name.trim() && c.name.trim() !== a.autoName ? { name: c.name.trim(), note: "new, named by you" } : { name: a.autoName, note: "new, named after the file" };
  const i = a.auto;
  if (!i) return { name: "", note: "Reading the file…" };
  if (i.kind === "export") return { name: i.name, note: `your export ${when(i.exportedAt)} (${i.exportFileName})` };
  if (i.kind === "same") return { name: i.name, note: "imported before (the same file)" };
  if (i.kind === "name") return { name: i.name, note: "imported before" };
  return { name: i.name, note: "new, named after the file" };
}

/** What the file-months reply said: the server's identity, or "fallback" (an older server, or no
 *  usable reply: the browser then reads the name itself once /start is in). */
export type IdentReply = { value: FileIdentity | "fallback" } | null;

/** The merge dialog's file identity, from the file-months reply and /start (in either order) and
 *  a choice under Change, which always wins. `ready` is false while the file is still being read:
 *  Compare and Show wait, so a review is never made under one file and shown under another. */
export function resolveIdentity(a: {
  uploadName: string | null;
  ident: IdentReply;
  choice: FileChoice | null;
  start: { files: readonly { id: string; name: string }[]; fileNamePattern?: string } | null;
  /** Files Show on the schedule / Apply made in this dialog (review #7049): listed under Change
   *  whichever file is chosen, though a /start read before they were made lacks them. */
  made?: readonly { id: string; name: string }[];
}) {
  const files = a.start?.files ?? [];
  // Review #7054: the browser's own name matching (fallback) knows the files made here too.
  const known = [...files, ...(a.made ?? []).filter((m) => !files.some((f) => f.id === m.id))];
  const autoName = a.uploadName === null ? "" : autoFileName(a.uploadName, a.start?.fileNamePattern ?? DEFAULT_FILE_NAME_PATTERN);
  const auto: FileIdentity | null = a.uploadName === null || !a.ident ? null
    : a.ident.value !== "fallback" ? a.ident.value
    : a.start ? recognizeFile({ uploadName: a.uploadName, autoName, exports: [], hashed: [], files: known }) : null;
  const c = a.choice;
  // Review #7034: a file the server recognized is trusted even when /start does not list it.
  // Review #7042: so is a file chosen or made here (Show on the schedule / Apply) after /start was read.
  const fileChoices = [...files];
  const add = (id: string, name: string) => { if (id !== "" && !fileChoices.some((f) => f.id === id)) fileChoices.push({ id, name }); };
  if (auto && auto.kind !== "new") add(auto.fileId, auto.name);
  for (const m of a.made ?? []) add(m.id, m.name);
  // A file picked from the list carries no name (it is listed already); never list a nameless entry.
  if (c && c.name.trim() !== "") add(c.fileId, c.name);
  const fileId = c ? c.fileId : auto && auto.kind !== "new" ? auto.fileId : "";
  /** The name a new file is made under: never empty once the file is known. */
  const newName = fileId !== "" ? "" : c ? c.name.trim() || autoName : auto?.kind === "new" ? auto.name : "";
  return { autoName, auto, fileChoices, fileId, newName, ready: a.uploadName === null || c !== null || auto !== null };
}
