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

/** Card #629: the saves that remember unmatched headers as other names for the people they were
 *  matched to. One save per person (a save replaces that person's whole list, review #3703), each
 *  naming the list the page loaded. A header that is already one of their names, or is their
 *  initials, is left out. Headers compare as the matcher compares them (case and spaces ignored). */
export function rememberAliasBodies(
  choices: readonly { staffId: string; header: string }[],
  staffAliases: Readonly<Record<string, readonly string[]>>,
  initialsById: Readonly<Record<string, string>>,
): { staffId: string; aliases: string[]; aliasesAtLoad: string[] }[] {
  const norm = (s: string) => s.normalize("NFC").trim().replace(/\s+/g, " ").toUpperCase();
  const out = new Map<string, { staffId: string; aliases: string[]; aliasesAtLoad: string[] }>();
  for (const { staffId, header } of choices) {
    const atLoad = [...(staffAliases[staffId] ?? [])];
    const body = out.get(staffId) ?? { staffId, aliases: [...atLoad], aliasesAtLoad: atLoad };
    const known = new Set([...body.aliases, initialsById[staffId] ?? ""].map(norm));
    const h = header.trim();
    if (h === "" || known.has(norm(h))) continue;
    body.aliases.push(h);
    out.set(staffId, body);
  }
  return [...out.values()];
}

/** Card #629 slice 2: the saves that remember texts as other codes for the shifts chosen for them.
 *  One save per shift type (a save replaces its whole list), each naming the list the review
 *  loaded. A text already remembered, or the shift's own code, is left out. */
export function rememberCodeBodies(
  codeAliases: Readonly<Record<string, readonly string[]>>,
  choices: readonly (readonly [text: string, shiftTypeId: string])[],
  codeById: Readonly<Record<string, string>>,
): { shiftTypeId: string; aliases: string[]; aliasesAtLoad: string[] }[] {
  const norm = (s: string) => s.normalize("NFC").trim().replace(/\s+/g, " ").toUpperCase();
  const out = new Map<string, { shiftTypeId: string; aliases: string[]; aliasesAtLoad: string[] }>();
  for (const [text, shiftTypeId] of choices) {
    const atLoad = [...(codeAliases[shiftTypeId] ?? [])];
    const body = out.get(shiftTypeId) ?? { shiftTypeId, aliases: [...atLoad], aliasesAtLoad: atLoad };
    const known = new Set([...body.aliases, codeById[shiftTypeId] ?? ""].map(norm));
    const t = text.trim();
    if (t === "" || known.has(norm(t))) continue;
    body.aliases.push(t);
    out.set(shiftTypeId, body);
  }
  return [...out.values()];
}

/** Review #3737: the shift a text is already remembered for, if any. The dialog's empty choice
 *  then reads "As remembered", since leaving it unchosen still uses the remembered code. */
export function rememberedCodeFor(codeAliases: Readonly<Record<string, readonly string[]>> | undefined, normalized: string): string | undefined {
  const norm = (s: string) => s.normalize("NFC").trim().replace(/\s+/g, " ").toUpperCase();
  const want = norm(normalized);
  for (const [id, list] of Object.entries(codeAliases ?? {})) if (list.some((a) => norm(a) === want)) return id;
  return undefined;
}

/** Card #628: the person a name is already remembered for (staff id), if any. Names compare as
 *  the matcher compares them (case and spaces ignored). */
export function rememberedNameFor(staffAliases: Readonly<Record<string, readonly string[]>> | undefined, normalized: string): string | undefined {
  const norm = (s: string) => s.normalize("NFC").trim().replace(/\s+/g, " ").toUpperCase();
  for (const [staffId, list] of Object.entries(staffAliases ?? {})) if (list.some((a) => norm(a) === normalized)) return staffId;
  return undefined;
}

/** Card #628: whether a name is also one of the file's column headers. Such a name cannot be
 *  remembered as a person's other name (the server refuses it), so the window does not offer it. */
export function isFileHeader(sheets: readonly { headers: readonly string[] }[], normalized: string): boolean {
  const norm = (s: string) => s.normalize("NFC").trim().replace(/\s+/g, " ").toUpperCase();
  return sheets.some((s) => s.headers.some((h) => norm(h) === normalized));
}

/** Card #641: which name rows the window shows after a review. A row the server asks about is
 *  shown. A row picked in this upload but no longer asked about stays shown while the server
 *  still reads it through the pick (an older server omits pickedNames: always); otherwise it is
 *  set aside, so it comes back when the server asks about it again (a list-column setting turned
 *  off and on). An unpicked row not asked about is dropped. */
export function keepPickedNames<T extends { normalized: string }>(
  prev: { shown: readonly T[]; hidden: readonly T[] },
  names: Readonly<Record<string, string>>,
  rv: { unknownNames?: readonly T[]; pickedNames?: readonly string[] },
): { shown: T[]; hidden: T[] } {
  const asked = rv.unknownNames ?? [];
  const seen = new Set(asked.map((u) => u.normalized));
  const shown: T[] = [...asked];
  const hidden: T[] = [];
  for (const u of [...prev.shown, ...prev.hidden]) {
    if (seen.has(u.normalized) || !names[u.normalized]) continue;
    seen.add(u.normalized);
    if (rv.pickedNames === undefined || rv.pickedNames.includes(u.normalized)) shown.push(u);
    else hidden.push(u);
  }
  shown.sort((p, q) => p.normalized.localeCompare(q.normalized));
  return { shown, hidden };
}
