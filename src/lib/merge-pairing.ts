/**
 * Card #993: one pairing of "Merge with a file", remembered, moved or forgotten in one step (P3b), and
 * "Don't import" remembered (P3c). One meaning per text: a code or name text is either an other code /
 * other name of one live owner, or a remembered skip (merge_skip_texts), or nothing. Every writer of a
 * text takes that kind's lock (codes: MERGE_CODE_ALIAS_LOCK_KEY, names: MERGE_ALIAS_LOCK_KEY) and reads
 * the owner inside it; the page names the owner it loaded (`expect`), and anything else is refused
 * (Stale → 409), never overwritten. Same checks as the Settings list of that kind.
 */
import type { Prisma } from "@/generated/prisma/client";
import { advisoryXactLock } from "@/lib/advisory-lock";
import { normalizeHeader } from "@/lib/merge-file-match";
import { ALIAS_MAX, parseAliases, parseCodeAliases } from "@/lib/merge-layouts";
import { MERGE_ALIAS_LOCK_KEY, MERGE_CODE_ALIAS_LOCK_KEY } from "@/lib/merge-store";
import { codeAliasContext, nameAliasContext } from "@/lib/merge-alias-context";
import { MERGE_SKIP, SKIP_TEXTS_MAX } from "@/lib/merge-skip";
import { forgetPersonAnswers } from "@/lib/merge-file-columns";

type Tx = Prisma.TransactionClient;
export type PairingKind = "code" | "name";
/** A shift type id (codes), a staff id (names), MERGE_SKIP, or null for no one. */
export type PairingOwner = string | null;
export type Actor = { id: string; name: string };


export { SKIP_TEXTS_MAX };

export class PairingRefused extends Error {}
export class PairingStale extends Error {}

/** Who remembered it, as merge uploads record who staged them (merge-form userName). */
export function actorName(session: unknown): string {
  const user = (session as { user?: { name?: string | null; email?: string | null } } | null)?.user;
  return (user?.name || user?.email || "A user").slice(0, 120);
}

export const stampOf = (actor: Actor, now = new Date()) => ({ createdAt: now, createdBy: actor.name.slice(0, 120), createdById: actor.id });

/** Normalize a pairing's text as the matcher reads it ("" when there is none). */
export const pairingText = (v: unknown) => (typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "");

async function skipRoom(tx: Tx, kind: PairingKind, key: string) {
  const n = await tx.mergeSkipText.count({ where: { kind, normalized: { not: key } } });
  if (n >= SKIP_TEXTS_MAX) throw new PairingRefused(`At most ${SKIP_TEXTS_MAX} ${kind === "code" ? "codes" : "names"} can be remembered as Don't import. Remove some first.`);
}

/** Two live people hold the name: no one owner (the list shows a conflict; a change is refused). */
const CONFLICT = Symbol("conflict");

/** How a code text is remembered now: its shift type, MERGE_SKIP, or null. Both forms (an older list
 *  save during a rollback): the alias wins, as readers take it. One predicate for setPairing and
 *  setPairings' stale pass (card #1020). */
function codeOwnerOf(existing: readonly { normalized: string; shiftTypeId: string }[], skipped: boolean, key: string): PairingOwner {
  return existing.find((x) => x.normalized === key)?.shiftTypeId ?? (skipped ? MERGE_SKIP : null);
}

/** How a name text is remembered now: its one live person, MERGE_SKIP, null, or CONFLICT. */
function nameOwnerOf(staff: readonly { id: string }[], existing: readonly { normalized: string; staffId: string }[], skipped: boolean, key: string): PairingOwner | typeof CONFLICT {
  const live = new Set(staff.map((s) => s.id));
  const owners = [...new Set(existing.filter((x) => x.normalized === key && live.has(x.staffId)).map((x) => x.staffId))];
  if (owners.length > 1) return CONFLICT;
  return owners[0] ?? (skipped ? MERGE_SKIP : null);
}

/**
 * Remember `text` as `to` (an owner, MERGE_SKIP, or null to forget it), when it is remembered as
 * `expect` now. Takes the kind's lock itself; call inside a transaction.
 */
export async function setPairing(tx: Tx, a: { kind: PairingKind; text: string; to: PairingOwner; expect: PairingOwner; actor: Actor }): Promise<void> {
  const { kind, text, to, expect, actor } = a;
  const key = normalizeHeader(text);
  if (text.length > ALIAS_MAX) throw new PairingRefused(`Use at most ${ALIAS_MAX} characters.`);
  if (kind === "code") {
    await advisoryXactLock(tx, MERGE_CODE_ALIAS_LOCK_KEY);
    const { types, existing } = await codeAliasContext(tx); // a deleted shift type's codes are free again
    const skip = await tx.mergeSkipText.findUnique({ where: { kind_normalized: { kind, normalized: key } }, select: { id: true } });
    const aliasOwner = existing.find((x) => x.normalized === key)?.shiftTypeId ?? null;
    const owner = codeOwnerOf(existing, !!skip, key);
    if (owner !== expect) throw new PairingStale();
    if (owner === to) {
      if (aliasOwner && skip) await tx.mergeSkipText.deleteMany({ where: { kind, normalized: key } });
      return;
    }
    if (to === MERGE_SKIP) {
      const real = types.find((t) => normalizeHeader(t.code) === key);
      if (real) throw new PairingRefused(`"${text}" is the shift code ${real.code} itself, which is always read as ${real.code}.`);
      await skipRoom(tx, kind, key);
    } else if (to !== null) {
      const rest = existing.filter((x) => x.normalized !== key);
      const withAliases = types.map((t) => ({ ...t, aliases: rest.filter((x) => x.shiftTypeId === t.id).map((x) => x.alias) }));
      const mine = withAliases.find((t) => t.id === to)?.aliases ?? [];
      const parsed = parseCodeAliases(to, [...mine, text], withAliases);
      if (!parsed.ok) throw new PairingRefused(parsed.error);
    }
    await tx.mergeCodeAlias.deleteMany({ where: { normalized: key } });
    await tx.mergeSkipText.deleteMany({ where: { kind, normalized: key } });
    if (to === MERGE_SKIP) await tx.mergeSkipText.create({ data: { kind, alias: text, normalized: key, ...stampOf(actor) } });
    else if (to !== null) await tx.mergeCodeAlias.create({ data: { shiftTypeId: to, alias: text, normalized: key, ...stampOf(actor) } });
    return;
  }
  await advisoryXactLock(tx, MERGE_ALIAS_LOCK_KEY);
  const { staff, existing, headers } = await nameAliasContext(tx);
  const skip = await tx.mergeSkipText.findUnique({ where: { kind_normalized: { kind, normalized: key } }, select: { id: true } });
  const owner = nameOwnerOf(staff, existing, !!skip, key);
  if (owner === CONFLICT) throw new PairingRefused(`"${text}" is remembered for more than one person. Fix it in Settings › File import.`);
  if (owner !== expect) throw new PairingStale();
  if (owner === to) {
    if (owner !== MERGE_SKIP && skip) await tx.mergeSkipText.deleteMany({ where: { kind, normalized: key } });
    return;
  }
  const rest = existing.filter((x) => x.normalized !== key);
  const people = staff.map((s) => ({ ...s, aliases: rest.filter((x) => x.staffId === s.id).map((x) => x.alias) }));
  if (to === MERGE_SKIP) {
    if (headers.some((h) => normalizeHeader(h) === key)) throw new PairingRefused(`"${text}" is the name of a column in the file, so it is read as that column.`);
    const p = people.find((x) => [x.initials, x.name, ...x.aliases].some((n) => normalizeHeader(n) === key));
    if (p) throw new PairingRefused(`"${text}" already matches ${p.initials}, so it is always read as ${p.initials}.`);
    await skipRoom(tx, kind, key);
  } else if (to !== null) {
    const mine = people.find((x) => x.id === to)?.aliases ?? [];
    const parsed = parseAliases(to, [...mine, text], people, headers);
    if (!parsed.ok) throw new PairingRefused(parsed.error);
  }
  // Card #1022 W2: a file's remembered "this column is person X" for the text goes too.
  await forgetPersonAnswers(tx, [key]);
  // Also drops the text from someone no longer on the staff list: it was not theirs to keep.
  await tx.mergeStaffAlias.deleteMany({ where: { normalized: key } });
  await tx.mergeSkipText.deleteMany({ where: { kind, normalized: key } });
  if (to === MERGE_SKIP) await tx.mergeSkipText.create({ data: { kind, alias: text, normalized: key, ...stampOf(actor) } });
  else if (to !== null) await tx.mergeStaffAlias.create({ data: { staffId: to, alias: text, normalized: key, ...stampOf(actor) } });
}

/** Card #1020: one change of the Pairings dialog's Save, as sent. */
export type PairingChange = { kind: PairingKind; text: string; to: PairingOwner; expect: PairingOwner };
export type PairingKey = { kind: PairingKind; normalized: string };
/** Changes one Save may send (checked before any database work). */
export const PAIRINGS_BATCH_MAX = 200;

/** Someone else changed these rows after the page loaded them: nothing was saved. */
export class PairingsStale extends Error {
  constructor(readonly rows: PairingKey[]) { super("stale"); }
}
/** The rules refuse this row's change (message names its text): nothing was saved. */
export class PairingRefusedAt extends Error {
  constructor(message: string, readonly row: PairingKey) { super(message); }
}

const idOrNull = (v: unknown): v is string | null => v === null || (typeof v === "string" && v !== "");

/**
 * Card #1020: the batch body `{ changes: [{ kind, text, to, expect }] }`, each item checked as the
 * one-pairing route checks its body, plus the length limit, 1..PAIRINGS_BATCH_MAX items, and one change
 * per text (kind + normalized). Pure: the route calls it before it touches the database.
 */
export function parsePairingChanges(body: Record<string, unknown> | null): { ok: true; changes: PairingChange[] } | { ok: false; error: string } {
  const raw = body?.changes;
  if (!Array.isArray(raw)) return { ok: false, error: "Send a list of changes." };
  if (raw.length === 0) return { ok: false, error: "There is nothing to save." };
  if (raw.length > PAIRINGS_BATCH_MAX) return { ok: false, error: `Save at most ${PAIRINGS_BATCH_MAX} changes at once.` };
  const seen = new Set<string>();
  const out: PairingChange[] = [];
  for (const item of raw) {
    const c = item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : null;
    if (!c || (c.kind !== "code" && c.kind !== "name")) return { ok: false, error: "Say whether each change is a code or a name." };
    const kind = c.kind;
    const text = pairingText(c.text);
    if (!text) return { ok: false, error: kind === "code" ? "Send the code to remember." : "Send the name to remember." };
    const named = (m: string) => ({ ok: false as const, error: `"${text}": ${m}` });
    if (text.length > ALIAS_MAX) return named(`Use at most ${ALIAS_MAX} characters.`);
    if (!idOrNull(c.to)) return named(kind === "code" ? "Choose a shift type." : "Choose a person.");
    if (!("expect" in c) || !idOrNull(c.expect)) return named("Reload the page and try again (the page did not say what it loaded).");
    const k = `${kind}|${normalizeHeader(text)}`;
    if (seen.has(k)) return named("The same pairing is changed twice.");
    seen.add(k);
    out.push({ kind, text, to: c.to, expect: c.expect });
  }
  return { ok: true, changes: out };
}

/**
 * Card #1020: the Pairings dialog's Save, all or nothing; call inside ONE transaction. Takes the code
 * lock, then the name lock (only the kinds it changes; no writer takes them the other way round), and
 * holds both to the end. First every row is checked against what the page loaded (`expect`), with the
 * predicate setPairing uses: any row changed meanwhile (a name now held by two people included) throws
 * PairingsStale naming them ALL, before anything is written. Then removals, then the rest in the order
 * sent, each through setPairing (its rules, its stamps, and card #1022 W2's forgetting of file answers);
 * a refusal throws PairingRefusedAt, and the caller's rollback undoes the rows already written.
 */
export async function setPairings(tx: Tx, changes: readonly PairingChange[], actor: Actor): Promise<PairingKey[]> {
  const keyOf = (c: PairingChange): PairingKey => ({ kind: c.kind, normalized: normalizeHeader(c.text) });
  const hasCode = changes.some((c) => c.kind === "code");
  const hasName = changes.some((c) => c.kind === "name");
  if (hasCode) await advisoryXactLock(tx, MERGE_CODE_ALIAS_LOCK_KEY);
  if (hasName) await advisoryXactLock(tx, MERGE_ALIAS_LOCK_KEY);
  const code = hasCode ? await codeAliasContext(tx) : null;
  const name = hasName ? await nameAliasContext(tx) : null;
  const skips = await tx.mergeSkipText.findMany({ where: { normalized: { in: changes.map((c) => keyOf(c).normalized) } }, select: { kind: true, normalized: true } });
  const skipped = new Set(skips.map((x) => `${x.kind}|${x.normalized}`));
  const stale: PairingKey[] = [];
  for (const c of changes) {
    const k = keyOf(c);
    const isSkipped = skipped.has(`${k.kind}|${k.normalized}`);
    const owner = c.kind === "code" ? codeOwnerOf(code!.existing, isSkipped, k.normalized) : nameOwnerOf(name!.staff, name!.existing, isSkipped, k.normalized);
    if (owner !== c.expect) stale.push(k);
  }
  if (stale.length) throw new PairingsStale(stale);
  const ordered = [...changes.filter((c) => c.to === null), ...changes.filter((c) => c.to !== null)];
  for (const c of ordered) {
    try {
      await setPairing(tx, { ...c, actor });
    } catch (e) {
      if (e instanceof PairingRefused) throw new PairingRefusedAt(`"${c.text}": ${e.message}`, keyOf(c));
      // Not expected (each text is checked above, under the same locks, and no two changes share one).
      if (e instanceof PairingStale) throw new PairingsStale([keyOf(c)]);
      throw e;
    }
  }
  return changes.map(keyOf);
}

/**
 * Card #993 P3c: a Settings list save replaces one owner's texts. A row whose text is unchanged keeps
 * when and by whom it was remembered; a new or changed one gets now and this person. Texts the list now
 * assigns are no longer remembered as Don't import (same lock, same transaction); other skips stay.
 */
export function keptStamps<R extends { alias: string; normalized: string; createdAt: Date | null; createdBy: string | null; createdById: string | null }>(
  before: readonly R[], aliases: readonly string[], actor: Actor, now = new Date(),
) {
  return aliases.map((alias) => {
    const normalized = normalizeHeader(alias);
    const old = before.find((b) => b.normalized === normalized && b.alias === alias);
    return { alias, normalized, ...(old ? { createdAt: old.createdAt, createdBy: old.createdBy, createdById: old.createdById } : stampOf(actor, now)) };
  });
}

/** Card #993 P3c-2: one remembered text in the Pairings list. `to` is the owner (a shift type id or a
 *  staff id), MERGE_SKIP for Don't import, or null when two people hold the name (`conflict`: the list
 *  shows it, and a change is refused until Settings fixes it). */
export type PairingRow = { text: string; normalized: string; to: string | null; createdAt: string | null; createdBy: string | null; conflict?: true };

type Stamped = { alias: string; normalized: string; createdAt: Date | null; createdBy: string | null };
const rowOf = (r: Stamped, to: string | null): PairingRow => ({ text: r.alias, normalized: r.normalized, to, createdAt: r.createdAt ? r.createdAt.toISOString() : null, createdBy: r.createdBy });
/** Newest first; not recorded (before P3c) last; then by text. */
function byNewest(a: PairingRow, b: PairingRow) {
  if (a.createdAt !== b.createdAt) return a.createdAt === null ? 1 : b.createdAt === null ? -1 : a.createdAt < b.createdAt ? 1 : -1;
  return a.text.localeCompare(b.text);
}

/**
 * Card #993 P3c-2: every remembered pairing, as the matcher reads them: live owners only (a deleted shift
 * type's codes and a removed person's names are left out), the pairing over a Don't import of the same
 * text. Reads only (never codeAliasContext, which releases deleted shift types' codes): call it in a
 * read-only transaction so the five reads see one moment.
 */
export async function listPairings(tx: Tx): Promise<{ codes: PairingRow[]; names: PairingRow[] }> {
  const sel = { alias: true, normalized: true, createdAt: true, createdBy: true } as const;
  const [types, staff, codeRows, nameRows, skipRows] = await Promise.all([
    tx.shiftType.findMany({ select: { id: true } }),
    tx.staff.findMany({ select: { id: true } }),
    tx.mergeCodeAlias.findMany({ select: { ...sel, shiftTypeId: true } }),
    tx.mergeStaffAlias.findMany({ select: { ...sel, staffId: true } }),
    tx.mergeSkipText.findMany({ select: { ...sel, kind: true } }),
  ]);
  const liveTypes = new Set(types.map((t) => t.id));
  const liveStaff = new Set(staff.map((s) => s.id));
  const codes = codeRows.filter((r) => liveTypes.has(r.shiftTypeId)).map((r) => rowOf(r, r.shiftTypeId));
  const names: PairingRow[] = [];
  const byText = new Map<string, typeof nameRows>();
  for (const r of nameRows) if (liveStaff.has(r.staffId)) byText.set(r.normalized, [...(byText.get(r.normalized) ?? []), r]);
  for (const rs of byText.values()) {
    const owners = new Set(rs.map((r) => r.staffId));
    names.push(owners.size === 1 ? rowOf(rs[0], rs[0].staffId) : { text: rs[0].alias, normalized: rs[0].normalized, to: null, createdAt: null, createdBy: null, conflict: true });
  }
  const taken = { code: new Set(codes.map((r) => r.normalized)), name: new Set(names.map((r) => r.normalized)) };
  for (const s of skipRows) {
    if (s.kind !== "code" && s.kind !== "name") continue;
    if (taken[s.kind].has(s.normalized)) continue; // both forms: the pairing wins, as readers take it
    (s.kind === "code" ? codes : names).push(rowOf(s, MERGE_SKIP));
  }
  return { codes: codes.sort(byNewest), names: names.sort(byNewest) };
}
