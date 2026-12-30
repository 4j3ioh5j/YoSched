// Card #67 — "a maximum is never broken": approving a request on a full day either
// re-arranges the grid legally or flags the request.
//
// `decideApproval` is the PURE decision (no prisma / next / fs). Given the engine
// input for the covering range, the request, its resolved placement and the policy,
// it either returns the exact assignment writes that honour the request without
// breaking any hard rule, or a plain-language reason why that is impossible.
//
// Shape of the decision:
//   A. the request is folded into the input as approved;
//   B. every covered day becomes a PIN (the requested shift, locked) unless the cell
//      is locked and already satisfies the request; a locked, unsatisfied cell and a
//      contradiction with one of the requester's OTHER approvals are impossible at once;
//   E. required followers of a working pin are pinned too (the engine only generates
//      followers for shifts it places itself);
//   F. a ladder of ever-wider free sets (the full day's holders, the day, the pay
//      period — the policy is the ceiling) is handed to the constrained re-solve
//      (`applyScenario`); only auto-placed cells may ever be freed;
//   G. the written grid is VERIFIED rule by rule, cell by cell, target by target —
//      caps, eligibility/availability, follow rules and required followers, the
//      conditional-availability dependents of every changed cell, per-staff hard
//      targets (rolling max / per-window min may not get worse) and every approved
//      request touching a written date. No aggregate score is trusted.
// Hand-placed, imported, locked and request-placed cells, and any cell covered by
// an approved request, are NEVER written (the never-write set NW); the write set is
// an allow-list of pins, frees and the engine's own follower placements.

import { countedHoursFn, targetFor, type AutoScheduleInput, type ScheduleShiftType } from "./auto-scheduler";
import { couldWorkOn, excessLeaveDays } from "./leave-policy";
import { applyScenario, freesForRing, pinHardLegality, type ScenarioFree, type ScenarioPin, type ScenarioPinRejection } from "./scenario";
import { buildDayCapLookup, dayKeyOf, type DayCapLookup } from "./day-cap";
import { dayCapViolations } from "./max-per-day";
import { buildFollowRuleMap, isShiftAllowedAfter } from "./follow-rules";
import { giveUpChoices, ownRequestPair, type OwnRequestRules } from "./own-request-next-day";
import { buildHolidayGroups } from "./holiday-rules";
import { gapBreaks } from "./shift-gap";
import { matchesWhen, standingToWhen } from "./recurrence";
import { availableForShift, type PayPeriodRange } from "./availability";
import { getWindowBounds, checkMinimumTargetMet, isAtRollingMaximum } from "./shift-eligibility";
import { targetPayPeriods } from "./shift-balance";
import {
  assignmentSatisfiesRequestOnDate,
  coversDate,
  describeRequest,
  eachDateInclusive,
  foldRequestsForDate,
  parseOffStrategyOrder,
  type ApprovalConflictPolicy,
  type PendingRequestMode,
  type RequestKind,
  type RequestStrength,
  type ScheduleRequestData,
} from "./schedule-requests";

export type ApprovalRequest = {
  id: string;
  staffId: string;
  kind: RequestKind;
  shiftTypeIds: string[];
  leaveShiftTypeId: string | null;
  startDate: string; // "YYYY-MM-DD" inclusive
  endDate: string;
  strength?: RequestStrength;
  offStrategyOrder?: string[];
};

/** A FIXED cell outside the engine's date range (the padding the server loads so
 *  windowed rules see the real neighbours): present in the verified grid, never
 *  freed, never written. */
export type ContextCell = { staffId: string; date: string; shiftTypeId: string; isLocked: boolean; source?: string };

export type ApprovalWrite = {
  staffId: string;
  date: string;
  shiftTypeId: string | null; // null = delete the cell
  source: "request" | "auto";
};

export type ApprovalDecision =
  | { ok: true; writes: ApprovalWrite[]; warnings: string[]; ring: number }
  | { ok: false; reason: string };

type Cell = { shiftTypeId: string; isLocked: boolean; source?: string };

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** "Mon 11/9" — the day as the reason sentences name it (UTC calendar date). */
export function dayLabel(date: string): string {
  const d = new Date(date + "T00:00:00Z");
  return `${DOW[d.getUTCDay()]} ${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

/** `date` moved by `days` whole days (UTC; "YYYY-MM-DD" in and out). */
export function shiftDate(date: string, days: number): string {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const keyOf = (staffId: string, date: string) => `${staffId}:${date}`;
function splitKey(k: string): [string, string] {
  const i = k.indexOf(":");
  return [k.slice(0, i), k.slice(i + 1)];
}

/** The plain sentence for a pin the constrained re-solve refused. */
export function reasonFromRejection(
  rej: ScenarioPinRejection,
  names: { initialsOf: (staffId: string) => string; codeOf: (shiftTypeId: string) => string; capOf: DayCapLookup },
): string {
  const day = dayLabel(rej.date);
  const ini = names.initialsOf(rej.staffId);
  const code = names.codeOf(rej.shiftTypeId);
  switch (rej.reason) {
    case "day-full": {
      const cap = names.capOf(rej.shiftTypeId, rej.date) ?? 0;
      return cap === 0 ? `${code} is not allowed on ${day}` : `${day} already has its ${cap} ${code}`;
    }
    case "ineligible":
      return `${ini} is not eligible for ${code} on ${day}`;
    case "unavailable":
      return `${ini} is unavailable on ${day}`;
    case "request-blocked":
      return `an approved off or leave request already covers ${day} for ${ini}`;
    case "manual-locked":
      return `${day} is locked for ${ini}`;
    case "unknown-staff":
      return "the staff member is not on the active roster";
    case "unknown-shift":
      return "the requested shift no longer exists";
    // Card #174: approval re-solves never set writableFrom, so this is not reached
    // today; kept so the sentence exists if one ever does.
    case "earlier-month":
      return `${day} is in an earlier month and can't be changed`;
  }
}

// The verifier and the hard-rule helpers it reads, built once per grid. decideApproval
// uses it for the forward path; verifyRippleRestore (card #70) for an Undo that puts the
// approval's displaced cells back. `requests` is the request set the grid is judged by;
// `coveredKeys` are the requester's covered cells (governed by B, never "never-write");
// `reqId` is the request being approved (null for a restore).
function buildApprovalVerifier(
  input: AutoScheduleInput,
  requests: ScheduleRequestData[],
  context: readonly ContextCell[],
  coveredKeys: ReadonlySet<string>,
  reqId: string | null,
) {
  const stById = new Map(input.shiftTypes.map((s) => [s.id, s] as const));
  const staffById = new Map(input.staff.map((s) => [s.id, s] as const));
  const codeOf = (id: string) => stById.get(id)?.code ?? "?";
  const initialsOf = (id: string) => staffById.get(id)?.initials ?? "?";
  const isOff = (id: string) => !!stById.get(id)?.isOffShift;
  const isAway = (id: string) => {
    const st = stById.get(id);
    return !!st && (st.isOffShift || st.isLeave);
  };
  const isWorkingShift = (st: ScheduleShiftType) => !st.isOffShift && !st.isLeave;
  const ppRanges: PayPeriodRange[] = input.payPeriods.map((pp) => ({ startDate: pp.startDate, endDate: pp.endDate }));
  const pendingMode: PendingRequestMode = input.schedulingPreferences.pendingRequestMode ?? "off";
  const beatWeekdays = input.schedulingPreferences.requestsBeatWeekdays === true; // card #1261
  const holidaySet = new Set(input.holidays.map((h) => h.date));
  const capOf = buildDayCapLookup(input.staffingRequirements, holidaySet);
  const dateSet = new Set(input.dates);
  const names = { initialsOf, codeOf, capOf };
  const offShiftId = input.shiftTypes.find((s) => s.isOffShift)?.id ?? null;
  const approved = requests.filter((r) => r.status === "approved");
  const approvedCovering = (staffId: string, date: string, excludeId?: string) =>
    approved.filter((r) => r.staffId === staffId && r.id !== excludeId && coversDate(r, date));

  // The engine's heldDayOffOrder: an effective-hard PURE day-off request with a
  // fulfilment order holds the day off for WORK placements (auto-scheduler.ts:644).
  const heldDayOff = (staffId: string, date: string): boolean => {
    for (const r of requests) {
      if (r.staffId !== staffId || !coversDate(r, date)) continue;
      const active = r.status === "approved" || (r.status === "pending" && pendingMode !== "off");
      if (!active || r.strength !== "hard") continue;
      if (r.status === "pending" && pendingMode === "soft") continue;
      if (parseOffStrategyOrder(r.offStrategyOrder).length === 0) continue;
      const pureOff =
        r.kind === "OFF" ||
        (r.kind === "REQUEST_SHIFT" && offShiftId !== null && r.shiftTypeIds.length === 1 && r.shiftTypeIds[0] === offShiftId);
      if (pureOff) return true;
    }
    return false;
  };

  // ── grids: baseline (engine range), context (fixed neighbours), base = both ──
  const baseline = new Map<string, Cell>();
  for (const a of input.existingAssignments) baseline.set(keyOf(a.staffId, a.date), { shiftTypeId: a.shiftTypeId, isLocked: a.isLocked, source: a.source });
  const contextMap = new Map<string, Cell>();
  const knownDates = new Set(input.dates);
  for (const c of context) {
    if (dateSet.has(c.date)) continue; // the engine range is the baseline's, never the context's
    contextMap.set(keyOf(c.staffId, c.date), { shiftTypeId: c.shiftTypeId, isLocked: c.isLocked, source: c.source });
    knownDates.add(c.date);
  }
  const base = new Map<string, Cell>([...contextMap, ...baseline]);
  // Card #340: count targets judge pay-period windows over the stored list extended across the
  // fixed context (anchored at the stored first period), the same as the engine (card #339).
  const { periods: targetPPs, anchor: targetAnchor } = targetPayPeriods(
    ppRanges,
    input.staff.flatMap((s) => s.shiftMinimumTargets ?? []),
    knownDates,
  );

  const isNW = (staffId: string, date: string): boolean => {
    const k = keyOf(staffId, date);
    if (coveredKeys.has(k)) return false; // the requester's covered keys are governed by B
    const cell = baseline.get(k);
    if (cell && (cell.isLocked || cell.source === "manual" || cell.source === "imported" || cell.source === "request")) return true;
    return approvedCovering(staffId, date).length > 0;
  };
  const followerBySource = new Map<string, { follower: ScheduleShiftType; scope: string }>();
  for (const r of input.requiredFollowers ?? []) {
    const f = stById.get(r.followerShiftId);
    if (f) followerBySource.set(r.sourceShiftId, { follower: f, scope: r.scope });
  }
  const followMap = buildFollowRuleMap(input.followRules ?? []);
  // Card #1303: a shift whose day off the person's own requests may give up. Approving is the department's yes, so
  // "Only when I approve" and "Automatically" count alike here.
  const ownRules: OwnRequestRules = {
    shiftOf: (id) => stById.get(id),
    followMap,
    followerOf: (id) => { const f = followerBySource.get(id); return f && { shiftId: f.follower.id, scope: f.scope }; },
  };
  const pairRequests = [...requests, ...(input.edgeRequests ?? []).filter((r) => r.id !== reqId)];
  const ownPair = (staffId: string, date: string, sourceId: string, nextId: string): boolean =>
    ownRequestPair(ownRules, pairRequests, pendingMode, staffId, date, sourceId, shiftDate(date, 1), nextId) !== null;

  // ── G. verify the written grid, rule by rule ──
  function verify(W: Map<string, Cell>, writes: ApprovalWrite[]): string | null {
    const isAssignedW = (s: string, d: string): boolean => {
      const c = W.get(keyOf(s, d));
      return !!c && !isAway(c.shiftTypeId);
    };
    const writtenKeys = new Set(writes.map((w) => keyOf(w.staffId, w.date)));

    // 1. the allow-list held
    for (const w of writes) {
      if (isNW(w.staffId, w.date)) return `a protected shift for ${initialsOf(w.staffId)} on ${dayLabel(w.date)} would change`;
      if (baseline.get(keyOf(w.staffId, w.date))?.isLocked) return `${dayLabel(w.date)} is locked for ${initialsOf(w.staffId)}`;
    }

    // 2. per-day Max, every kind (leave included), on the grid as it will be saved
    const proposed = writes.filter((w) => w.shiftTypeId !== null).map((w) => ({ staffId: w.staffId, date: w.date, shiftTypeId: w.shiftTypeId! }));
    const current = [...W.entries()].map(([k, c]) => {
      const [staffId, date] = splitKey(k);
      return { staffId, date, shiftTypeId: c.shiftTypeId };
    });
    const v = dayCapViolations(proposed, current, capOf)[0];
    if (v) return reasonFromRejection({ ...v, reason: "day-full" }, names);

    // 3. every written WORKING cell: eligibility, request block, availability on W
    for (const w of writes) {
      if (!w.shiftTypeId) continue;
      const st = stById.get(w.shiftTypeId);
      const staff = staffById.get(w.staffId);
      if (!st) return "the requested shift no longer exists";
      if (!staff) return `${w.staffId} is not on the active roster`;
      if (!isWorkingShift(st)) continue;
      const legality = pinHardLegality(staff, st, w.date, ppRanges, isAssignedW, requests, pendingMode, isAway, beatWeekdays);
      if (legality !== "ok") return reasonFromRejection({ staffId: w.staffId, date: w.date, shiftTypeId: w.shiftTypeId, reason: legality }, names);
      if (heldDayOff(w.staffId, w.date)) return `an approved off request already covers ${dayLabel(w.date)} for ${staff.initials}`;
    }

    // 4. follow rules across every written boundary; required followers present
    const sourceCells = new Map<string, Cell>(); // written working cells with a spec, and the day-before cells of every write
    for (const w of writes) {
      const k = keyOf(w.staffId, w.date);
      const cell = W.get(k);
      if (cell && followerBySource.has(cell.shiftTypeId)) sourceCells.set(k, cell);
      const pk = keyOf(w.staffId, shiftDate(w.date, -1));
      const prev = W.get(pk);
      if (prev && followerBySource.has(prev.shiftTypeId)) sourceCells.set(pk, prev);
    }
    for (const w of writes) {
      if (!w.shiftTypeId) continue;
      const ini = initialsOf(w.staffId);
      const prev = W.get(keyOf(w.staffId, shiftDate(w.date, -1)));
      if (prev && !isShiftAllowedAfter(followMap, prev.shiftTypeId, w.shiftTypeId, isOff(w.shiftTypeId))
        && !ownPair(w.staffId, shiftDate(w.date, -1), prev.shiftTypeId, w.shiftTypeId)) {
        return `${codeOf(w.shiftTypeId)} cannot follow ${codeOf(prev.shiftTypeId)} for ${ini} on ${dayLabel(w.date)}`;
      }
      const nd = shiftDate(w.date, 1);
      const next = W.get(keyOf(w.staffId, nd));
      if (next && !isShiftAllowedAfter(followMap, w.shiftTypeId, next.shiftTypeId, isOff(next.shiftTypeId))
        && !ownPair(w.staffId, w.date, w.shiftTypeId, next.shiftTypeId)) {
        return `${codeOf(next.shiftTypeId)} cannot follow ${codeOf(w.shiftTypeId)} for ${ini} on ${dayLabel(nd)}`;
      }
    }
    for (const [k, cell] of sourceCells) {
      const st = stById.get(cell.shiftTypeId);
      const spec = followerBySource.get(cell.shiftTypeId);
      if (!st || !spec || !isWorkingShift(st)) continue;
      const [staffId, date] = splitKey(k);
      const nd = shiftDate(date, 1);
      if (!knownDates.has(nd)) continue; // beyond what is loaded: the engine never looks there either
      const next = W.get(keyOf(staffId, nd));
      const runEnd = spec.scope === "each_day" || next?.shiftTypeId !== cell.shiftTypeId;
      if (!runEnd) continue;
      const F = spec.follower;
      // A work follower must be there; an off/leave follower is satisfied by any non-working next day.
      const satisfied = next?.shiftTypeId === F.id || (!isWorkingShift(F) && (!next || isAway(next.shiftTypeId)))
        || (!!next && ownPair(staffId, date, cell.shiftTypeId, next.shiftTypeId)); // card #1303
      if (!satisfied) return `a required ${F.code} after ${st.code} is missing for ${initialsOf(staffId)} on ${dayLabel(nd)}`;
    }

    // 5. conditional-availability dependents of every changed cell
    const changedByDate = new Map<string, Set<string>>();
    for (const w of writes) {
      let s = changedByDate.get(w.date);
      if (!s) changedByDate.set(w.date, (s = new Set()));
      s.add(w.staffId);
    }
    for (const [d, changed] of changedByDate) {
      for (const S of input.staff) {
        if (changed.has(S.id)) continue;
        if (!S.availabilityRules.some((r) => r.conditionStaffId && changed.has(r.conditionStaffId))) continue;
        const c = W.get(keyOf(S.id, d));
        if (!c) continue;
        const st = stById.get(c.shiftTypeId);
        if (!st || !isWorkingShift(st) || st.ignoresWorkingDays) continue;
        const asked = beatWeekdays && foldRequestsForDate(requests, S.id, d, isAway, pendingMode).forcedShiftIds.has(st.id);
        if (!availableForShift(S.availabilityRules, d, ppRanges, isAssignedW, asked)) {
          return `${S.initials} would no longer be available to work on ${dayLabel(d)}`;
        }
      }
    }

    // 6. per-staff HARD targets: no new rolling-max overage, no deeper per-window min shortfall
    const writtenStaff = new Set(writes.map((w) => w.staffId));
    for (const sid of writtenStaff) {
      const staff = staffById.get(sid);
      if (!staff) continue;
      for (const t of staff.shiftMinimumTargets ?? []) {
        if ((t.strength ?? "rule") !== "rule") continue;
        const heldIn = (G: Map<string, Cell>): string[] =>
          [...G.entries()]
            .filter(([k, c]) => c.shiftTypeId === t.shiftTypeId && splitKey(k)[0] === sid)
            .map(([k]) => splitKey(k)[1])
            .sort();
        const hb = heldIn(base);
        const hw = heldIn(W);
        if (t.maxCount != null) {
          const over = (held: string[]) => new Set(held.filter((d) => isAtRollingMaximum(t, d, held.filter((x) => x !== d), targetPPs)));
          const ob = over(hb);
          for (const d of over(hw)) {
            if (!ob.has(d)) return `${staff.initials} would be over their ${codeOf(t.shiftTypeId)} maximum on ${dayLabel(d)}`;
          }
        }
        if (t.minCount > 0) {
          const windows = new Map<string, { start: string; end: string }>();
          for (const d of input.dates) {
            const b = getWindowBounds(t, d, targetPPs, targetAnchor);
            if (b) windows.set(`${b.start}|${b.end}`, b);
          }
          for (const b of windows.values()) {
            const shortfall = (held: string[]) => Math.max(0, t.minCount - checkMinimumTargetMet(t, held.filter((d) => d >= b.start && d <= b.end)).current);
            if (shortfall(hw) > shortfall(hb)) return `${staff.initials} would fall short of their ${codeOf(t.shiftTypeId)} minimum`;
          }
        }
      }
    }

    // 8. approved requests (anyone's) touching a written date
    for (const R of approved) {
      const days = eachDateInclusive(R.startDate, R.endDate);
      if (!days.some((d) => writtenKeys.has(keyOf(R.staffId, d)))) continue;
      const cellOn = (G: Map<string, Cell>, d: string) => G.get(keyOf(R.staffId, d))?.shiftTypeId ?? null;
      if (R.id === reqId) {
        for (const d of days) {
          if (!assignmentSatisfiesRequestOnDate(R, cellOn(W, d), isOff)) return `the request would not be honored on ${dayLabel(d)}`;
        }
        continue;
      }
      for (const d of days) {
        if (!knownDates.has(d)) continue;
        if (assignmentSatisfiesRequestOnDate(R, cellOn(base, d), isOff) && !assignmentSatisfiesRequestOnDate(R, cellOn(W, d), isOff)) {
          return `${initialsOf(R.staffId)}'s approved ${describeRequest(R, codeOf)} on ${dayLabel(d)} would be broken`;
        }
      }
    }
    return null;
  }

  return {
    stById, staffById, codeOf, initialsOf, isOff, isAway, isWorkingShift, ppRanges, pendingMode, holidaySet, capOf,
    dateSet, names, offShiftId, approved, approvedCovering, heldDayOff, baseline, contextMap, knownDates, base, isNW,
    followerBySource, followMap, ownPair, verify,
  };
}

export function decideApproval(
  input: AutoScheduleInput,
  req: ApprovalRequest,
  placement: string,
  policy: ApprovalConflictPolicy,
  context: readonly ContextCell[] = [],
): ApprovalDecision {
  const impossible = (reason: string): ApprovalDecision => ({ ok: false, reason });

  // ── A. the input copy: this request present as a human-approved hard request ──
  const approvedReq: ScheduleRequestData = {
    id: req.id,
    staffId: req.staffId,
    startDate: req.startDate,
    endDate: req.endDate,
    kind: req.kind,
    shiftTypeIds: req.shiftTypeIds,
    leaveShiftTypeId: req.leaveShiftTypeId,
    strength: "hard",
    status: "approved",
    autoApproved: false,
    receivedAt: null,
    offStrategyOrder: req.offStrategyOrder ?? [],
  };
  const requests: ScheduleRequestData[] = [...(input.scheduleRequests ?? []).filter((r) => r.id !== req.id), approvedReq];
  const copy: AutoScheduleInput = { ...input, scheduleRequests: requests };
  const covered = eachDateInclusive(req.startDate, req.endDate);
  const coveredKeys = new Set(covered.map((d) => keyOf(req.staffId, d)));
  const V = buildApprovalVerifier(input, requests, context, coveredKeys, req.id);
  const {
    stById, staffById, codeOf, initialsOf, isOff, isAway, isWorkingShift, holidaySet, capOf,
    dateSet, names, offShiftId, approvedCovering, heldDayOff, baseline, contextMap, base, isNW,
    followerBySource, ownPair, verify,
  } = V;


  const requester = staffById.get(req.staffId);
  if (!requester) return impossible("the staff member is not on the active roster");
  const placementSt = stById.get(placement);
  if (!placementSt) return impossible("the requested shift no longer exists");

  // ── B. covered days → pins ──
  // Card #175 (leave policy "up-to-target"): a LEAVE request is charged only for days
  // the requester would work, and never past their pay-period target. Per covered day
  // the pin is the leave shift, or the off shift (X) when the day already holds X, when
  // their availability rules say they don't work it, or when the leave would take them
  // past target (latest days first). X honours a LEAVE request (they are off either way).
  const offSt = input.shiftTypes.find((s) => s.isOffShift) ?? null;
  const capLeave = req.kind === "LEAVE" && (input.schedulingPreferences.leaveHoursPolicy ?? "up-to-target") === "up-to-target" && offSt !== null;
  // Card #183: a conditional rule's condition person is judged exactly when their day is fixed
  // already — a cell this approval never re-arranges (locked, hand-entered, imported or
  // request-placed, as isNW), or a read-only cell outside the range. Anything else is
  // undecided and read optimistically.
  const knownFixed = (sid: string, d: string): boolean | undefined => {
    const k = keyOf(sid, d);
    const c = baseline.get(k);
    if (c && (c.isLocked || c.source === "manual" || c.source === "imported" || c.source === "request")) return !isAway(c.shiftTypeId);
    const x = contextMap.get(k);
    return x ? !isAway(x.shiftTypeId) : undefined;
  };
  const pinShift = new Map<string, string>(); // covered date → the shift pinned there
  // Card #183 (Codex #1419): X only where a day off may follow the day before and precede the
  // day after (an earlier pin of this request, else the saved cell); otherwise the leave stays.
  const leaveFollowMap = buildFollowRuleMap(input.followRules ?? []);
  const dayOffFollows = (d: string): boolean => {
    const at = (x: string) => pinShift.get(x) ?? base.get(keyOf(req.staffId, x))?.shiftTypeId;
    const prev = at(shiftDate(d, -1));
    const next = at(shiftDate(d, 1));
    return (!prev || isShiftAllowedAfter(leaveFollowMap, prev, offSt!.id, true))
      && (!next || isShiftAllowedAfter(leaveFollowMap, offSt!.id, next, isOff(next)));
  };
  const pins: ScenarioPin[] = [];
  const pinnedKeys = new Set<string>();
  const coveredPinned: string[] = [];
  const otherApprovalsAllow = (d: string, shiftTypeId: string): boolean =>
    approvedCovering(req.staffId, d, req.id).every((R) => assignmentSatisfiesRequestOnDate(R, shiftTypeId, isOff));
  for (const d of covered) {
    if (!dateSet.has(d)) return impossible(`${dayLabel(d)} is outside the scheduling range`);
    const cell = baseline.get(keyOf(req.staffId, d));
    if (cell?.isLocked) {
      if (assignmentSatisfiesRequestOnDate(req, cell.shiftTypeId, isOff)) continue; // untouched
      return impossible(`${dayLabel(d)} is locked and holds ${codeOf(cell.shiftTypeId)} for ${requester.initials}`);
    }
    let shift = placement;
    if (capLeave) {
      if (cell && isOff(cell.shiftTypeId)) shift = cell.shiftTypeId; // already off: keep that X
      else if (!couldWorkOn(requester.availabilityRules, d, input.payPeriods, knownFixed) && dayOffFollows(d)) shift = offSt!.id;
    }
    // V4-1: the requester's OTHER approvals on this day are hard rules too.
    for (const R of approvedCovering(req.staffId, d, req.id)) {
      if (!assignmentSatisfiesRequestOnDate(R, shift, isOff)) {
        return impossible(`${requester.initials} is already approved for ${describeRequest(R, codeOf)} on ${dayLabel(d)}`);
      }
    }
    pinShift.set(d, shift);
    coveredPinned.push(d);
  }
  if (capLeave) {
    // Past the target: per pay period, over the grid with these pins applied (a pin over a
    // worked day replaces its hours), turn the latest leave pins into X while still over.
    const hoursOf = countedHoursFn(input);
    for (const pp of input.payPeriods) {
      const leave = coveredPinned
        .filter((d) => d >= pp.startDate && d <= pp.endDate && pinShift.get(d) === placement)
        .map((d) => ({ date: d, hours: hoursOf(req.staffId, placement, d) }));
      if (leave.length === 0) continue;
      let other = 0;
      for (const [k, c] of base) {
        const i = k.lastIndexOf(":");
        if (k.slice(0, i) !== req.staffId) continue;
        const d = k.slice(i + 1);
        if (d < pp.startDate || d > pp.endDate) continue;
        if (pinShift.has(d)) continue; // replaced by its pin
        other += hoursOf(req.staffId, c.shiftTypeId, d);
      }
      for (const d of coveredPinned) {
        const s = pinShift.get(d)!;
        if (d >= pp.startDate && d <= pp.endDate && s !== placement) other += hoursOf(req.staffId, s, d);
      }
      // A leave day another approval forbids as X stays leave: its hours are fixed, and
      // it must not use up the excess an earlier, convertible day could take.
      const convertible = leave.filter((l) => otherApprovalsAllow(l.date, offSt!.id));
      for (const l of leave) if (!convertible.includes(l)) other += l.hours;
      for (const d of excessLeaveDays(targetFor(requester, pp), other, convertible)) pinShift.set(d, offSt!.id);
    }
  }
  for (const d of coveredPinned) {
    const shift = pinShift.get(d)!;
    pins.push({ staffId: req.staffId, date: d, shiftTypeId: shift, away: isAway(shift) });
    pinnedKeys.add(keyOf(req.staffId, d));
  }

  // ── D. never-free (never-write: isNW, in buildApprovalVerifier) ──
  const isNF = (staffId: string, date: string): boolean => {
    const k = keyOf(staffId, date);
    if (pinnedKeys.has(k) || isNW(staffId, date)) return true;
    const cell = baseline.get(k);
    return !cell || cell.source !== "auto"; // undefined provenance is not freeable
  };

  // ── E. required followers of the pinned source ──
  const w0 = new Map<string, Cell>(base);
  for (const p of pins) w0.set(keyOf(p.staffId, p.date), { shiftTypeId: p.shiftTypeId, isLocked: true, source: "request" });
  const pinSpec = followerBySource.get(placement);
  if (pinSpec && isWorkingShift(placementSt)) {
    const F = pinSpec.follower;
    const workFollower = isWorkingShift(F);
    const followerDates = new Set<string>();
    for (const p of pins) {
      if (pinSpec.scope === "each_day") followerDates.add(shiftDate(p.date, 1));
      else if (pinSpec.scope === "each_run") {
        let end = p.date;
        while (w0.get(keyOf(req.staffId, shiftDate(end, 1)))?.shiftTypeId === placement) end = shiftDate(end, 1);
        followerDates.add(shiftDate(end, 1));
      }
    }
    for (const fd of [...followerDates].sort()) {
      const fail = (why: string) => impossible(`a required ${F.code} after ${placementSt.code} could not be placed on ${dayLabel(fd)} (${why})`);
      const k = keyOf(req.staffId, fd);
      const cell = w0.get(k);
      if (cell && ownPair(req.staffId, shiftDate(fd, -1), placement, cell.shiftTypeId)) continue; // card #1303: no day off owed, also just past the range
      if (!dateSet.has(fd)) {
        if (contextMap.get(k)?.shiftTypeId === F.id) continue; // already there, outside the range
        return fail("outside the scheduling range");
      }
      if (cell?.shiftTypeId === F.id) {
        // Already holds the follower: pin the same value so no free can take it.
        if (!pinnedKeys.has(k)) { pins.push({ staffId: req.staffId, date: fd, shiftTypeId: F.id, away: isAway(F.id) }); pinnedKeys.add(k); }
        continue;
      }
      if (pinnedKeys.has(k)) return fail(`that day is requested as ${codeOf(cell!.shiftTypeId)}`);
      if (isNW(req.staffId, fd)) return fail(cell ? `that day holds ${codeOf(cell.shiftTypeId)}` : "that day is held by another approved request");
      if (cell && cell.source !== "auto") return fail(`that day holds ${codeOf(cell.shiftTypeId)}`);
      if (workFollower && holidaySet.has(fd)) return fail("holiday");
      if (workFollower && heldDayOff(req.staffId, fd)) return fail("that day is requested off");
      pins.push({ staffId: req.staffId, date: fd, shiftTypeId: F.id, away: isAway(F.id) });
      pinnedKeys.add(k);
    }
  }

  // ── F0. holders of a pinned shift on a day at its Max ──
  const frees0 = new Map<string, ScenarioFree>();
  for (const p of pins) {
    const cap = capOf(p.shiftTypeId, p.date);
    if (cap == null) continue;
    const code = codeOf(p.shiftTypeId);
    // A Max of 0 means the shift is not allowed that day at all: no holder to move, no policy
    // can help (review #328: this used to dereference an absent holder).
    if (cap === 0) return impossible(`${code} is not allowed on ${dayLabel(p.date)}`);
    const holders = input.existingAssignments.filter((a) => a.date === p.date && a.shiftTypeId === p.shiftTypeId && a.staffId !== p.staffId);
    if (holders.length < cap) continue;
    if (policy === "flag") return impossible(`${dayLabel(p.date)} already has its ${cap} ${code}`);
    const immovable = holders.filter((h) => isNF(h.staffId, h.date));
    if (immovable.length >= cap) {
      const h = immovable[0];
      const cell = baseline.get(keyOf(h.staffId, h.date))!;
      const why = cell.isLocked
        ? `locked for ${initialsOf(h.staffId)}`
        : approvedCovering(h.staffId, h.date).length > 0
          ? `held by ${initialsOf(h.staffId)} for another approved request`
          : `set by hand for ${initialsOf(h.staffId)}`;
      return impossible(`${dayLabel(p.date)} already has its ${cap} ${code} (${why})`);
    }
    const freeable = holders.filter((h) => !isNF(h.staffId, h.date));
    for (const h of freeable) frees0.set(keyOf(h.staffId, h.date), { staffId: h.staffId, date: h.date });
  }

  // ── Card #1303: the hours of a pair of requested days ──
  // The second day replaces a day off, so it may take the person over their hours. Then one or two of their OWN days
  // that nobody asked for go: the hour-filling shift, placed by the scheduler, tied to nothing, on a day that can
  // spare it. The whole result is verified again; when nothing fits the approval stands, as ever, with a warning.
  const hoursOf = countedHoursFn(input);
  /** Would giving up `dates` leave two stretches of a shift closer than its hard minimum gap, where they weren't before? */
  const splitsGap = (before: Map<string, Cell>, after: Map<string, Cell>, dates: string[]): boolean => {
    if (dates.length === 0) return false;
    const sorted = [...dates].sort();
    return input.shiftTypes.some((st) => {
      const gap = st.minGapStrength === "rule" ? Math.floor(st.minGapDays ?? 0) : 0;
      const pairs = (G: Map<string, Cell>) => gapBreaks((d) => G.get(keyOf(req.staffId, d))?.shiftTypeId === st.id, sorted[0], sorted[sorted.length - 1], gap);
      const old = pairs(before);
      return [...pairs(after)].some((p) => !old.has(p));
    });
  };
  const makeRoom = (W: Map<string, Cell>, writes: ApprovalWrite[], engineWarnings: readonly string[]): { writes: ApprovalWrite[]; warnings: string[] } => {
    const isPair = (d: string): boolean => {
      const a = W.get(keyOf(req.staffId, d)), b = W.get(keyOf(req.staffId, shiftDate(d, 1)));
      return !!a && !!b && ownPair(req.staffId, d, a.shiftTypeId, b.shiftTypeId);
    };
    const pairDays = covered.filter((d) => isPair(d) || isPair(shiftDate(d, -1)));
    const fill = input.shiftTypes.find((s) => s.isFillShift);
    const warnings: string[] = [];
    const settled: string[] = []; // the pay periods a day was given up in
    const mine = input.standingCommitments.filter((c) => c.staffId === req.staffId);
    const groupSlots = new Set(buildHolidayGroups(input.holidays, input.holidayRules ?? [], input.dates[0], input.dates[input.dates.length - 1])
      .flatMap((g) => g.slots.map((x) => `${x.shiftTypeId}:${x.date}`)));
    for (const pp of input.payPeriods.filter((p) => pairDays.some((d) => d >= p.startDate && d <= p.endDate))) {
      const days = input.dates.filter((d) => d >= pp.startDate && d <= pp.endDate);
      const hoursIn = (G: Map<string, Cell>) => days.reduce((n, d) => {
        const c = G.get(keyOf(req.staffId, d));
        return c ? n + hoursOf(req.staffId, c.shiftTypeId, d) : n;
      }, 0);
      const target = targetFor(requester, pp), before = hoursIn(base), after = hoursIn(W);
      if (!(target > 0) || after <= target || after <= before) continue;
      const spare = days.filter((d) => {
        const k = keyOf(req.staffId, d), cell = baseline.get(k);
        if (!fill || !cell || cell.isLocked || cell.source !== "auto" || cell.shiftTypeId !== fill.id) return false;
        if (pinnedKeys.has(k) || W.get(k)?.shiftTypeId !== fill.id || writes.some((w) => keyOf(w.staffId, w.date) === k)) return false;
        if (requests.some((r) => r.staffId === req.staffId && coversDate(r, d))) return false;
        if (mine.some((c) => c.shiftTypeId === fill.id && matchesWhen(standingToWhen(c), d, input.payPeriods))) return false;
        if (fill.weekendPaired || followerBySource.has(fill.id) || groupSlots.has(`${fill.id}:${d}`)) return false;
        const prev = W.get(keyOf(req.staffId, shiftDate(d, -1)));
        if (prev && followerBySource.get(prev.shiftTypeId)?.follower.id === fill.id) return false;
        const need = input.staffingRequirements.find((r) => r.shiftTypeId === fill.id && r.dayKey === dayKeyOf(d, holidaySet))?.minCount ?? 0;
        return input.staff.filter((s) => W.get(keyOf(s.id, d))?.shiftTypeId === fill.id).length > need;
      });
      const choices = giveUpChoices(spare.map((d) => ({ date: d, hours: hoursOf(req.staffId, fill!.id, d) })), { before, after, target });
      const picked = choices.find((dates) => {
        const freed = dates.map((d): ApprovalWrite => ({ staffId: req.staffId, date: d, shiftTypeId: offShiftId, source: "auto" }));
        const G = new Map(W);
        for (const f of freed) {
          if (f.shiftTypeId === null) G.delete(keyOf(f.staffId, f.date));
          else G.set(keyOf(f.staffId, f.date), { shiftTypeId: f.shiftTypeId, isLocked: false, source: "auto" });
        }
        if (verify(G, [...writes, ...freed]) !== null || splitsGap(W, G, dates)) return false;
        writes = [...writes, ...freed];
        W = G;
        return true;
      });
      if (picked && picked.length > 0) settled.push(pp.startDate);
      if (picked && picked.length > 0) warnings.push(`${requester.initials}: ${codeOf(fill!.id)} on ${[...picked].sort().map(dayLabel).join(" and ")} given up to make room`);
      const now = hoursIn(W);
      if (now > target) warnings.push(`${requester.initials}: ${now - target}h over their target in the pay period from ${dayLabel(pp.startDate)}`);
      else if (now < target && settled.includes(pp.startDate)) warnings.push(`${requester.initials}: ${target - now}h under their target in the pay period from ${dayLabel(pp.startDate)}`);
    }
    // The engine's own hours warnings for such a period describe the grid before the day was given up.
    const stale = (w: string) => w.startsWith(`${requester.initials}: `) && w.includes(" target — ") && settled.some((start) => w.includes(`in PP ${start}`));
    return { writes, warnings: [...engineWarnings.filter((w) => !stale(w)), ...warnings] };
  };

  // ── F. the ladder ──
  const ceiling = policy === "flag" ? 0 : policy === "resolve-day" ? 1 : 2;
  const touched = new Set(pins.map((p) => p.date));
  let lastReason: string | null = null;
  for (let ring = 0; ring <= ceiling; ring++) {
    const frees = new Map(frees0);
    for (const f of freesForRing(copy, pinnedKeys, touched, ring)) {
      if (!isNF(f.staffId, f.date)) frees.set(keyOf(f.staffId, f.date), f);
    }
    const outcome = applyScenario(copy, pins, [...frees.values()]);
    if (!outcome.applied) return impossible(reasonFromRejection(outcome.rejected[0], names));

    // Allowed writes: pins ∪ frees ∪ the engine's follower placements for cells that are
    // THEMSELVES kept (pins or frees). A follower of a fill the engine made elsewhere is
    // discarded with its source (review #328: deriving it from every change wrote unrelated
    // follower cells even under the "never move anyone" policy).
    const retained = new Set<string>([...pinnedKeys, ...frees.keys()]);
    const allowed = new Set<string>(retained);
    const resultMap = new Map(outcome.grid.map((c) => [keyOf(c.staffId, c.date), c.shiftTypeId] as const));
    for (const ch of outcome.changes) {
      if (!ch.after) continue;
      if (!retained.has(keyOf(ch.staffId, ch.date))) continue;
      const spec = followerBySource.get(ch.after.shiftTypeId);
      const st = stById.get(ch.after.shiftTypeId);
      if (!spec || !st || !isWorkingShift(st)) continue;
      let fd: string;
      if (spec.scope === "each_day") fd = shiftDate(ch.date, 1);
      else if (spec.scope === "each_run") {
        let end = ch.date;
        while (resultMap.get(keyOf(ch.staffId, shiftDate(end, 1))) === ch.after.shiftTypeId) end = shiftDate(end, 1);
        fd = shiftDate(end, 1);
      } else continue;
      if (isNW(ch.staffId, fd)) continue;
      const b = baseline.get(keyOf(ch.staffId, fd));
      if (b && b.source !== "auto") continue;
      allowed.add(keyOf(ch.staffId, fd));
    }

    const writes: ApprovalWrite[] = [];
    const written = new Set<string>();
    for (const ch of outcome.changes) {
      const k = keyOf(ch.staffId, ch.date);
      if (!allowed.has(k)) continue; // an engine blank fill elsewhere is never written
      writes.push({ staffId: ch.staffId, date: ch.date, shiftTypeId: ch.after?.shiftTypeId ?? null, source: coveredKeys.has(k) ? "request" : "auto" });
      written.add(k);
    }
    // A covered cell that already holds the shift is still re-sourced as request-placed
    // (what approval has always done), so a later auto run never treats it as its own.
    for (const d of coveredPinned) {
      const k = keyOf(req.staffId, d);
      if (written.has(k)) continue;
      const b = baseline.get(k);
      const shift = pinShift.get(d)!; // card #175: that day's own pin (leave or X), never a blanket placement
      if (b && b.shiftTypeId === shift && b.source === "request") continue;
      writes.push({ staffId: req.staffId, date: d, shiftTypeId: shift, source: "request" });
      written.add(k);
    }

    const W = new Map<string, Cell>(base);
    for (const w of writes) {
      const k = keyOf(w.staffId, w.date);
      if (w.shiftTypeId === null) W.delete(k);
      else W.set(k, { shiftTypeId: w.shiftTypeId, isLocked: baseline.get(k)?.isLocked ?? false, source: w.source });
    }
    const reason = verify(W, writes);
    if (reason === null) {
      const room = makeRoom(W, writes, outcome.softWarnings);
      return { ok: true, writes: room.writes, warnings: room.warnings, ring };
    }
    lastReason = reason;
  }
  return impossible(lastReason ?? `no legal re-arrangement within the ${ceiling >= 2 ? "pay period" : "day"}`);
}

// ── Card #70: Undo of an approval puts its ripple back ──
// One displaced cell the approval changed: what it held before (null = empty) and what the
// approval wrote (null = it deleted the cell). `before` keeps the provenance the restore
// writes back (source, autoMonth), so a re-created auto cell still belongs to its run.
export type RippleCell = {
  staffId: string;
  date: string;
  before: { shiftTypeId: string; source: string; autoMonth: string | null } | null;
  after: { shiftTypeId: string; source: string } | null;
};

/** Parse a stored approvalRipple. Anything malformed → null (treated as "nothing to restore"). */
export function parseRipple(raw: unknown): RippleCell[] | null {
  if (!Array.isArray(raw)) return null;
  const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  const out: RippleCell[] = [];
  for (const c of raw) {
    if (!c || typeof c !== "object") return null;
    const { staffId, date, before, after } = c as Record<string, unknown>;
    if (!str(staffId) || !str(date)) return null;
    let b: RippleCell["before"] = null;
    if (before !== null) {
      const o = before as Record<string, unknown> | undefined;
      if (!o || !str(o.shiftTypeId) || !str(o.source) || !(o.autoMonth === null || str(o.autoMonth))) return null;
      b = { shiftTypeId: o.shiftTypeId, source: o.source, autoMonth: (o.autoMonth as string | null) };
    }
    let a: RippleCell["after"] = null;
    if (after !== null) {
      const o = after as Record<string, unknown> | undefined;
      if (!o || !str(o.shiftTypeId) || !str(o.source)) return null;
      a = { shiftTypeId: o.shiftTypeId, source: o.source };
    }
    out.push({ staffId, date, before: b, after: a });
  }
  return out;
}

/** The compare-and-set: every ripple cell must still hold exactly what the approval wrote —
 *  same shift AND same source, unlocked (a hand re-paste of the same shift flips the source
 *  to "manual" and fails here), or still be empty when the approval deleted it. Returns the
 *  first cell that changed, or null when all still match. */
export function rippleChangedCell(
  ripple: readonly RippleCell[],
  current: ReadonlyMap<string, { shiftTypeId: string; source: string; isLocked: boolean }>,
): RippleCell | null {
  for (const c of ripple) {
    const now = current.get(keyOf(c.staffId, c.date));
    if (c.after === null) {
      if (now) return c;
      continue;
    }
    if (!now || now.isLocked || now.shiftTypeId !== c.after.shiftTypeId || now.source !== c.after.source) return c;
  }
  return null;
}

/** Judge the grid an Undo would save — the current grid (the request already released, in
 *  the same transaction) with every ripple cell put back — by the SAME hard-rule verifier
 *  the approval used. Returns the plain reason it can't be saved, or null. `input` is built
 *  under the day locks over a range covering every ripple date; `context` is the pad bands. */
export function verifyRippleRestore(
  input: AutoScheduleInput,
  context: readonly ContextCell[],
  ripple: readonly RippleCell[],
  undone: { requestId: string; staffId: string; dates: readonly string[] },
): string | null {
  // The grid is judged as it was before the approval: without the request being undone (it
  // goes back to where it was), and its own covered cells are restored by B's rules, not
  // refused as "never-write" for holding its own placement.
  const requests = (input.scheduleRequests ?? []).filter((r) => r.id !== undone.requestId);
  const coveredKeys = new Set(undone.dates.map((d) => keyOf(undone.staffId, d)));
  const V = buildApprovalVerifier({ ...input, scheduleRequests: requests }, requests, context, coveredKeys, null);
  const writes: ApprovalWrite[] = [];
  const W = new Map<string, Cell>(V.base);
  for (const c of ripple) {
    if (!V.dateSet.has(c.date)) return `${dayLabel(c.date)} is outside the scheduling range`;
    const k = keyOf(c.staffId, c.date);
    if (c.before === null) {
      W.delete(k);
      writes.push({ staffId: c.staffId, date: c.date, shiftTypeId: null, source: "auto" });
    } else {
      W.set(k, { shiftTypeId: c.before.shiftTypeId, isLocked: false, source: c.before.source });
      writes.push({ staffId: c.staffId, date: c.date, shiftTypeId: c.before.shiftTypeId, source: c.before.source as ApprovalWrite["source"] });
    }
  }
  return V.verify(W, writes);
}
