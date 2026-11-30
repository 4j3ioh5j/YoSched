/**
 * Card #624: what the merge window shows for people with no column and for columns YoSched could
 * not match, from the review's own shapes. Pure, so the wire shape is tested.
 */

export type NoColumn = { sheet: string; staffIds: string[] };
export type Unmatched = { sheet: string; col: number; header: string; reason: string };

/** "AB, CD" when every read sheet lacks the same people; otherwise each person with the sheets
 *  that lack them: "AB (JAN 2026), CD". Empty when no one is missing. */
export function noColumnText(entries: readonly NoColumn[], sheetCount: number, initials: (id: string) => string): string {
  const sheetsOf = new Map<string, string[]>();
  for (const e of entries) for (const id of e.staffIds) (sheetsOf.get(id) ?? sheetsOf.set(id, []).get(id)!).push(e.sheet);
  return [...sheetsOf.entries()]
    .map(([id, sheets]) => ({ name: initials(id), sheets }))
    .sort((x, y) => x.name.localeCompare(y.name))
    .map(({ name, sheets }) => (sheets.length >= sheetCount ? name : `${name} (${sheets.join(", ")})`))
    .join(", ");
}

/** One entry per header (the mapping is chosen per header), with the sheets it is on. */
export function groupUnmatched(list: readonly Unmatched[]): { header: string; sheets: string[] }[] {
  const out = new Map<string, { header: string; sheets: string[] }>();
  for (const u of list) {
    const g = out.get(u.header) ?? out.set(u.header, { header: u.header, sheets: [] }).get(u.header)!;
    if (!g.sheets.includes(u.sheet)) g.sheets.push(u.sheet);
  }
  return [...out.values()];
}

export type OnlyInLists = { sheet: string; staffIds: string[]; headers: string[] };

/** Card #627: "Compared only where the file lists them (CARD, OTHER): CW, JM", or "" for none. */
export function listsOnlyText(entries: readonly OnlyInLists[], sheetCount: number, initials: (id: string) => string): string {
  if (entries.length === 0) return "";
  const headers = [...new Set(entries.flatMap((e) => e.headers))];
  return `Compared only where the file lists them (${headers.join(", ")}): ${noColumnText(entries, sheetCount, initials)}`;
}
