/**
 * Card #611 slice 4: the merge review's picks and its blocking and rule checks. Pure.
 * Every check is made on the WHOLE proposed schedule: the live cells with every row picked
 * from the file applied, removals included, so two picks that only clash together are caught.
 * The grid's everyday warnings (rules, staffing, hours, shift counts) are run by the review
 * screen with the grid's own functions; apply checks everything again under locks (slice 5).
 */
import type { DiffRow, FileValue } from "./merge-file-diff";
import { dayCapViolations, type DayCapCell } from "./max-per-day";
import type { MergeSettings } from "./merge-settings";

export type ReviewPick = "ask" | "yosched" | "file" | "skip" | { option: number };
export type HardKind = "locked" | "ineligible" | "unavailable" | "request-blocked" | "day-cap" | "follower";
export type HardWarning = { kind: HardKind; blocking: boolean; message: string };
export type LiveCell = { shiftTypeId: string; isLocked: boolean };
export type Legality = "ok" | "ineligible" | "unavailable" | "request-blocked";

export type HardCheckInput = {
  rows: readonly DiffRow[];
  picks: ReadonlyMap<string, ReviewPick>;
  /** Live cells for the range and its padding: "staffId|date" → cell. */
  live: ReadonlyMap<string, LiveCell>;
  shiftCode: (shiftTypeId: string) => string;
  staffInitials: (staffId: string) => string;
  /** pinHardLegality, bound to the rules, pay periods and requests. */
  legality: (staffId: string, shiftTypeId: string, date: string, isAssigned: (staffId: string, date: string) => boolean) => Legality;
  capOf: (shiftTypeId: string, date: string) => number | null | undefined;
  /** Required followers by source shift id. */
  followers: ReadonlyMap<string, { followerId: string; scope: string }>;
  hardRuleMode: MergeSettings["hardRuleMode"];
  /** Not off and not leave: only these are checked for eligibility and followers (as approvals do). */
  isWorking: (shiftTypeId: string) => boolean;
  /** Off or leave. */
  isAway: (shiftTypeId: string) => boolean;
  /** People whose availability rules depend on this person working or not (conditional rules). */
  dependents: (staffId: string) => readonly string[];
};

const key = (staffId: string, date: string) => `${staffId}|${date}`;
const valueOf = (v: FileValue | undefined): string | null => (v && v.kind === "shift" ? v.shiftTypeId : null);

/** What a pick puts into YoSched. A blank file cell, or a conflict inside the file that no one
 *  has resolved, never turns into a deletion. */
export function placedValue(row: DiffRow, pick: ReviewPick): { change: false } | { change: true; shiftTypeId: string | null } {
  if (typeof pick === "object") {
    if (row.class !== "in-file-conflict") return { change: false };
    const opt = row.fileOptions?.[pick.option];
    return opt ? { change: true, shiftTypeId: valueOf(opt) } : { change: false };
  }
  if (pick !== "file" || !row.file) return { change: false };
  return { change: true, shiftTypeId: valueOf(row.file) };
}

/** A pick set for many rows at once. "file" leaves the rows where it would mean nothing (a blank
 *  file cell, an unresolved conflict inside the file) as they were. */
export function bulkPick(row: DiffRow, current: ReviewPick, pick: "ask" | "yosched" | "file" | "skip"): ReviewPick {
  if (pick === "file" && (row.class === "file-blank" || row.class === "in-file-conflict")) return current;
  return pick;
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function hardChecks(input: HardCheckInput): Map<string, HardWarning[]> {
  const { rows, picks, live } = input;
  // The proposed schedule: live, with every picked change applied (null = no assignment).
  const changes = new Map<string, string | null>();
  const changedRows: DiffRow[] = [];
  for (const r of rows) {
    const p = placedValue(r, picks.get(key(r.staffId, r.date)) ?? "ask");
    if (p.change) { changes.set(key(r.staffId, r.date), p.shiftTypeId); changedRows.push(r); }
  }
  const at = (staffId: string, date: string): string | null => {
    const k = key(staffId, date);
    return changes.has(k) ? changes.get(k)! : live.get(k)?.shiftTypeId ?? null;
  };
  // As approvals judge it: a day off or leave is not "assigned" for conditional availability.
  const workingIn = (get: (s: string, d: string) => string | null) => (s: string, d: string) => { const v = get(s, d); return v !== null && !input.isAway(v); };
  const isAssigned = workingIn(at);
  const liveAssigned = workingIn((s, d) => live.get(key(s, d))?.shiftTypeId ?? null);

  const out = new Map<string, HardWarning[]>();
  const push = (k: string, w: HardWarning) => { const l = out.get(k); if (l) l.push(w); else out.set(k, [w]); };
  const ruleBlocks = input.hardRuleMode === "block";
  // As approvals judge it: the follower itself, or for an off-type follower an empty or away day.
  const followerMet = (followerId: string, v: string | null) => v === followerId || (!input.isWorking(followerId) && (v === null || input.isAway(v)));
  const name = input.staffInitials;
  const code = input.shiftCode;

  for (const r of changedRows) {
    const k = key(r.staffId, r.date);
    const placed = changes.get(k)!;
    if (live.get(k)?.isLocked) {
      push(k, { kind: "locked", blocking: true, message: `${name(r.staffId)} on ${r.date} is locked in YoSched. Unlock it first to take the file's value.` });
      continue;
    }
    if (placed !== null && input.isWorking(placed)) {
      const legal = input.legality(r.staffId, placed, r.date, isAssigned);
      if (legal !== "ok") {
        const why = legal === "ineligible" ? `is not eligible for ${code(placed)}`
          : legal === "unavailable" ? "is not available that day"
          : "has an approved request that rules it out";
        push(k, { kind: legal, blocking: ruleBlocks, message: `${name(r.staffId)} ${why} on ${r.date}.` });
      }
      // Required follower after the placed shift.
      const spec = input.followers.get(placed);
      if (spec) {
        const next = addDays(r.date, 1);
        const runEnds = spec.scope !== "each_run" || at(r.staffId, next) !== placed;
        if (runEnds && !followerMet(spec.followerId, at(r.staffId, next))) {
          push(k, { kind: "follower", blocking: ruleBlocks, message: `${code(placed)} needs ${code(spec.followerId)} the next day (${next}); ${name(r.staffId)} would have ${at(r.staffId, next) ? code(at(r.staffId, next)!) : "nothing"} then.` });
        }
      }
    }
    // A follower the day before's shift needs, now changed away.
    const prev = at(r.staffId, addDays(r.date, -1));
    const prevSpec = prev && input.isWorking(prev) ? input.followers.get(prev) : undefined;
    if (prev && prevSpec && !followerMet(prevSpec.followerId, placed) && (prevSpec.scope !== "each_run" || placed !== prev)) {
      push(k, { kind: "follower", blocking: ruleBlocks, message: `${code(prev)} on ${addDays(r.date, -1)} needs ${code(prevSpec.followerId)} on ${r.date}; this change would leave ${placed ? code(placed) : "nothing"} there.` });
    }
    // People whose availability depends on this person: checked again on the proposed schedule
    // where they work that day and are not changed themselves; only a NEW problem is reported.
    for (const other of input.dependents(r.staffId)) {
      const ok = key(other, r.date);
      if (changes.has(ok)) continue;
      const theirs = live.get(ok)?.shiftTypeId;
      if (!theirs || !input.isWorking(theirs)) continue;
      const now = input.legality(other, theirs, r.date, isAssigned);
      if (now === "ok" || input.legality(other, theirs, r.date, liveAssigned) !== "ok") continue;
      const why = now === "ineligible" ? `would not be eligible for ${code(theirs)}` : now === "unavailable" ? "would not be available" : "would be ruled out by an approved request";
      push(k, { kind: now, blocking: ruleBlocks, message: `${name(other)} ${why} on ${r.date} once ${name(r.staffId)}'s day changes.` });
    }
  }

  // Day caps: every placed cell together, against the live day.
  const proposed: DayCapCell[] = [];
  for (const r of changedRows) {
    const v = changes.get(key(r.staffId, r.date));
    if (v && !live.get(key(r.staffId, r.date))?.isLocked) proposed.push({ staffId: r.staffId, date: r.date, shiftTypeId: v });
  }
  if (proposed.length) {
    const dates = new Set(proposed.map((p) => p.date));
    const current: DayCapCell[] = [];
    for (const [k, c] of live) {
      if (changes.has(k)) continue; // a picked change (a removal included) replaces this cell
      const [staffId, date] = k.split("|");
      if (dates.has(date)) current.push({ staffId, date, shiftTypeId: c.shiftTypeId });
    }
    for (const v of dayCapViolations(proposed, current, input.capOf)) {
      push(key(v.staffId, v.date), { kind: "day-cap", blocking: ruleBlocks, message: `${code(v.shiftTypeId)} on ${v.date} would be over its most per day (${input.capOf(v.shiftTypeId, v.date)}).` });
    }
  }
  return out;
}

export const PICKS_MAX = 20_000;
export const PICK_KEY_MAX = 80;

/** Picks posted by the review screen: "staffId|date" → pick. Null when any entry is not one. */
export function parsePicks(v: unknown): Record<string, ReviewPick> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > PICKS_MAX) return null;
  const out: Record<string, ReviewPick> = {};
  for (const [k, p] of entries) {
    if (k.length > PICK_KEY_MAX || !/^[^|]+\|\d{4}-\d{2}-\d{2}$/.test(k)) return null;
    if (p === "ask" || p === "yosched" || p === "file" || p === "skip") out[k] = p;
    else if (p && typeof p === "object" && Number.isInteger((p as { option?: unknown }).option) && (p as { option: number }).option >= 0 && (p as { option: number }).option < 20) out[k] = { option: (p as { option: number }).option };
    else return null;
  }
  return out;
}

/** This upload's date column per sheet: sheet name → 0-based column. */
/** Card #629 slice 2: this upload's reading of texts that are no shift code, as posted
 *  ({ text: shiftTypeId }). Keys are normalized as the matcher compares them. undefined: none
 *  posted; null: malformed. Whether each id is a current shift type is checked by the review. */
export const CODES_MAX = 200;
export function parseCodes(v: unknown): Record<string, string> | undefined | null {
  if (v === undefined) return undefined;
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > CODES_MAX) return null;
  const out: Record<string, string> = {};
  for (const [k, id] of entries) {
    const key = k.normalize("NFC").trim().replace(/\s+/g, " ").toUpperCase();
    if (!key || key.length > 60 || typeof id !== "string" || !id || id.length > 64) return null;
    out[key] = id;
  }
  return out;
}

/** Card #628: this upload's picks for names in list cells (normalized text → staff id), with
 *  the same bounds as the code picks. */
export function parseNames(v: unknown): Record<string, string> | undefined | null {
  return parseCodes(v);
}

export function parseDateCols(v: unknown, maxSheets: number): Record<string, number> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > maxSheets) return null;
  const out: Record<string, number> = {};
  for (const [k, c] of entries) {
    if (k.length > 200 || typeof c !== "number" || !Number.isInteger(c) || c < 0 || c > 16_384) return null;
    out[k] = c;
  }
  return out;
}
