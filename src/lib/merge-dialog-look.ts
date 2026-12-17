/**
 * Card #1018 L1: the text in the Merge dialog's file boxes and which month chips are dimmed, as in the
 * approved mockup M1 (_scratch/merge-proposal/template.html): "1 sheet · Jan 1 – Jan 31, 2027 · 33
 * people" under the Import file, "Exported Dec 15, 2026 12:41 · Jan 1 – Jan 31, 2027" under the
 * Export file. A part that is not known is left out, never guessed.
 */

import type { FileChoice, FileIdentity } from "./merge-file-name";
import { wallClock } from "./time-zone";

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The file box's icon text. */
export function fileBadge(name: string): "XLSX" | "CSV" {
  return /\.csv$/i.test(name) ? "CSV" : "XLSX";
}

/** "Jan 1 – Jan 31, 2027", "Dec 1, 2026 – Jan 31, 2027", "Jan 5, 2027"; "" for a malformed range. */
export function datesText(r: { start: string; end: string }): string {
  const a = ISO.exec(r.start);
  const b = ISO.exec(r.end);
  if (!a || !b || r.start > r.end) return "";
  const day = (m: RegExpExecArray) => `${MON[Number(m[2]) - 1]} ${Number(m[3])}`;
  if (r.start === r.end) return `${day(a)}, ${a[1]}`;
  return a[1] === b[1] ? `${day(a)} – ${day(b)}, ${b[1]}` : `${day(a)}, ${a[1]} – ${day(b)}, ${b[1]}`;
}

const count = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;

/** The gray line under the picked file: sheets · dates · people, each only when known. */
export function importMeta(m: { sheets?: unknown; dates?: { start: string; end: string } | null; people?: unknown }): string {
  const parts: string[] = [];
  if (count(m.sheets)) parts.push(`${m.sheets} ${m.sheets === 1 ? "sheet" : "sheets"}`);
  const d = m.dates ? datesText(m.dates) : "";
  if (d) parts.push(d);
  if (count(m.people)) parts.push(`${m.people} ${m.people === 1 ? "person" : "people"}`);
  return parts.join(" · ");
}

/** The gray line under a recognized YoSched download: when (24-hour, in the app's zone, card #320) · its dates. */
export function exportMeta(exportedAt: string, range: { start: string; end: string } | null, zone: string): string {
  const t = new Date(exportedAt);
  if (Number.isNaN(t.getTime())) return "Exported";
  const w = wallClock(t, zone);
  const two = (n: number) => String(n).padStart(2, "0");
  const when = `${MON[w.month - 1]} ${w.day}, ${w.year} ${two(w.hour)}:${two(w.minute)}`;
  const d = range ? datesText(range) : "";
  return d ? `Exported ${when} · ${d}` : `Exported ${when}`;
}

/** Mockup M1: the row's two end chips are dimmed (dashed, faint) unless picked or in the file. */
export function chipDim(i: number, n: number, picked: boolean, inFile: boolean): boolean {
  return n > 2 && (i === 0 || i === n - 1) && !picked && !inFile;
}

/** Mockup M1's Export file box: the file in YoSched this upload is (its name) and one gray line saying
 *  how YoSched knows. A recognized download shows its own file name and when it was made; a choice
 *  under Change always wins, as in identityLine (merge-file-name.ts). */
export function exportBox(
  a: { auto: FileIdentity | null; choice: FileChoice | null; files: readonly { id: string; name: string }[]; autoName: string },
  zone: string,
): { name: string; meta: string } {
  const c = a.choice;
  if (c?.by === "made") return { name: c.name, meta: "Added to YoSched" };
  if (c && c.fileId) return { name: a.files.find((f) => f.id === c.fileId)?.name ?? c.name, meta: "Chosen by you" };
  if (c) return { name: c.name.trim() || a.autoName, meta: "A file not imported before" };
  const i = a.auto;
  if (!i) return { name: "", meta: "Reading the file…" };
  if (i.kind === "export") return { name: i.exportFileName, meta: exportMeta(i.exportedAt, i.range ?? null, zone) };
  if (i.kind === "same") return { name: i.name, meta: "Imported before" };
  if (i.kind === "name") return { name: i.name, meta: "Same name as a file imported before" };
  return { name: i.name, meta: "A file not imported before" };
}

/** Card #1018 L1: the count the More ▾ menu shows after "Pairings…" (mockup: "Pairings… · 14"), from the
 *  Pairings list's GET answer: codes plus names. null (no count shown) for a refusal or another shape. */
export function pairingsCountOf(ok: boolean, body: unknown): number | null {
  if (!ok || !body || typeof body !== "object") return null;
  const b = body as { codes?: unknown; names?: unknown };
  return Array.isArray(b.codes) && Array.isArray(b.names) ? b.codes.length + b.names.length : null;
}

/** Card #1018 L2: the text a question's menu draws (mockup M1b "CALL ▾"): the chosen option's label;
 *  null, so the placeholder shows, for no choice (`none`) or a value no option has (a stale choice
 *  never borrows another option's label). Values are compared exactly ("0" is a date column). L3a: `none`
 *  null means no value is the placeholder (the Pairings list draws its own "—" option). */
export function pairSelectText(options: readonly { value: string; label: string }[], value: string, none: string | null): string | null {
  if (value === none) return null;
  return options.find((o) => o.value === value)?.label ?? null;
}

/** The matcher's header rule (merge-file-match normalizeHeader), copied so the dialog does not pull the
 *  matcher into the browser bundle; a test keeps the two the same. */
export function headerKey(s: string): string {
  return s.normalize("NFC").trim().replace(/\s+/g, " ").toUpperCase();
}

/** Card #1018 L2 (review #7262 W2, #7265): the date question's choices, one per date column: its header
 *  (spaces collapsed, as a select shows it), or "column N" when blank; a header two date columns share by
 *  the matcher's rule (headerKey) keeps the column number ("DATE (column 3)"), so no two choices read the same. */
export function dateColumnLabels(headers: readonly (string | undefined)[], dateCols: readonly number[]): string[] {
  const text = (c: number) => (headers[c] ?? "").trim().replace(/\s+/g, " ");
  const key = (c: number) => headerKey(headers[c] ?? "");
  return dateCols.map((c) => {
    const t = text(c);
    if (!t) return `column ${c + 1}`;
    return dateCols.some((d) => d !== c && key(d) === key(c)) ? `${t} (column ${c + 1})` : t;
  });
}
