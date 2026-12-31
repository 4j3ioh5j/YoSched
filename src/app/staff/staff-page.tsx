"use client";

import { appliedDiff, undoList, type ListApplied } from "@/lib/eligibility-undo";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useEscape } from "@/lib/use-escape";
import { staffLoginStatusFromClient, type StaffLoginStatus } from "@/lib/staff-login-status";
import { loginOptionsForStaff, relinkLoginLocal } from "@/lib/staff-login-link";
import { undoThenRelink, type RestoreOutcome } from "@/lib/staff-undo-relink";
import { initSavedActive, applySavedActive, canLinkLogin, type SavedActiveEvent } from "@/lib/staff-saved-active";
import { SavedRows } from "@/lib/staff-saved-rows";
import { ruleToWhen, isPlainWeekdayWhen, whenToColumns, describeWhen, standingToWhen } from "@/lib/recurrence";
import { RecurrencePicker } from "./recurrence-picker";
import { FrequencyPicker } from "./frequency-picker";
import { describeFrequency, type ShiftMinTarget } from "@/lib/shift-eligibility";
import { isValidFixedHours } from "@/lib/fte";
import { DecimalField } from "@/components/decimal-field";
import { rulesPatch, undoRulesPatch, afterRulesSave, withoutRules, type RuleKey, type RulesPatch, type RuleVersions } from "@/lib/staff-rule-patch";
import { AllocatedTime, FteSplitBar, draftProblem, fteSplit, type AllocatedPerson } from "./allocated-time";
import type { AllocationRow } from "@/lib/allocation";
import { useSchedHref } from "../schedule-providers";
import { buttonClass } from "@/components/ui/button";

// Login-setup badge shown per staff row. Credentials/activation are managed on /users
// (deep links below, for users:edit only); the link itself can also be changed in the
// staff edit window ("Login").
const LOGIN_STATUS_STYLE: Record<StaffLoginStatus, { label: string; cls: string }> = {
  active: { label: "Active", cls: "bg-emerald-700/40 text-emerald-300" },
  disabled: { label: "Disabled", cls: "bg-slate-600/40 text-slate-300" },
  needs_setup: { label: "Needs setup", cls: "bg-amber-700/40 text-amber-300" },
  none: { label: "No login", cls: "bg-red-900/40 text-red-300" },
};

function LoginStatusBadge({ status, staffId, staffActive, loginUserId, canEditUsers }: {
  status: StaffLoginStatus;
  staffId: string;
  staffActive: boolean;
  loginUserId: string | null;
  canEditUsers: boolean;
}) {
  const schedHref = useSchedHref();
  const s = LOGIN_STATUS_STYLE[status];
  let link: { href: string; label: string; title: string } | null = null;
  if (canEditUsers && status === "none" && staffActive) {
    link = { href: `/users?create=${encodeURIComponent(staffId)}`, label: "Create login", title: "Create a login for this staff member" };
  } else if (canEditUsers && status !== "active" && status !== "none" && loginUserId) {
    link = { href: `/users?edit=${encodeURIComponent(loginUserId)}`, label: "manage →", title: "Manage this login on the Users page" };
  }
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={`text-[10px] px-1.5 py-0.5 rounded ${s.cls}`}>{s.label}</span>
      {link && (
        <Link
          href={schedHref(link.href)}
          onClick={(e) => e.stopPropagation()}
          className="text-[10px] text-blue-400 hover:underline"
          title={link.title}
        >
          {link.label}
        </Link>
      )}
    </span>
  );
}

type LoginRow = { id: string; name: string; email: string | null; staffId: string | null; isActive: boolean; loginComplete: boolean; isShell: boolean };

async function putUserLink(id: string, staffId: string | null): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; error: string }> {
  const res = await fetch("/api/users", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, staffId }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) return { ok: false, error: (body as { error?: string }).error ?? `Request failed (${res.status})` };
  return { ok: true, body };
}

/** The staff edit window's "Login" row: link, change or unlink this staff member's login.
 *  Applies immediately (independent of the staff Save/Cancel). Rule 1: a login already
 *  linked elsewhere is never offered. Changing A→B unlinks A first, then links B. */
function LoginLinkRow({ staffId, staffActive, logins, onChange }: {
  staffId: string;
  staffActive: boolean;
  logins: LoginRow[];
  onChange: (next: LoginRow[]) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const current = logins.find((u) => u.staffId === staffId) ?? null;
  const options = loginOptionsForStaff(logins, staffId);

  async function choose(nextId: string) {
    setErr("");
    if ((current?.id ?? "") === nextId) return;
    if (current?.isShell && !confirm(`${current.name}'s login is empty (no email, no password) and will be deleted when it is unlinked. Continue?`)) return;
    setBusy(true);
    let rows = logins;
    try {
      if (current) {
        const r = await putUserLink(current.id, null);
        if (!r.ok) { setErr(r.error); return; }
        rows = r.body.deleted ? rows.filter((u) => u.id !== current.id) : rows.map((u) => (u.id === current.id ? { ...u, staffId: null } : u));
        onChange(rows);
      }
      if (nextId) {
        const r = await putUserLink(nextId, staffId);
        if (!r.ok) { setErr(r.error); return; }
        rows = rows.map((u) => (u.id === nextId ? { ...u, staffId } : u));
        onChange(rows);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <FieldRow label="Login" description={staffActive ? "The user account this staff member signs in with (applies immediately)" : "Activate this staff member to link a login"}>
      <div className="flex flex-col items-end gap-1">
        <select
          aria-label="Login"
          className="w-56 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-sm disabled:opacity-50"
          value={current?.id ?? ""}
          disabled={busy || (!staffActive && !current)}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">— none —</option>
          {options.map((o) => (
            <option key={o.id} value={o.id} disabled={!staffActive && o.id !== current?.id}>{o.label}</option>
          ))}
        </select>
        {err && <span className="text-xs text-red-400 max-w-56 text-right">{err}</span>}
      </div>
    </FieldRow>
  );
}

// The unified WHEN columns (slice 3b/4). Carried end-to-end so an explicit
// rule authored via the RecurrencePicker round-trips losslessly. When whenKind
// is null the rule is legacy-shaped and the server bridges from pattern/cycle*.
type WhenFields = {
  whenKind?: string | null;
  whenDays?: number[] | null;
  whenPpWeek?: number | null;
  whenOrds?: number[] | null;
  whenCycleUnit?: string | null;
  whenCycleN?: number | null;
  whenCycleOffset?: number | null;
};

type AvailabilityRule = WhenFields & {
  type: string;
  strength: string;
  conditionStaffId?: string | null;
  conditionType?: string | null;
};

type ShiftEligibilityRuleData = WhenFields & {
  shiftTypeId: string;
  type: string;
  strength: string;
};

type ShiftMinimumTargetData = {
  shiftTypeId: string;
  minCount: number;
  maxCount?: number | null;
  window: string;
  windowDays?: number | null;
  windowCount?: number | null;
  strength?: string; // card #189: "rule" (Hard) | "preference" (Prefer)
};

// StandingCommitment carries the unified WHEN columns (slice 7 dropped its legacy
// dayOfWeek + frequency columns). The picker writes when*; the scheduler reads
// via standingToWhen.
type StandingCommitmentData = WhenFields & {
  shiftTypeId: string;
  notes?: string | null;
};

// Per-staff shift-hour override. durationHrs is the legacy base; the day-type
// values fall back to it when null. The editor writes explicit weekday/weekend
// values, so a UI-created row carries all three.
type ShiftOverrideData = {
  shiftTypeId: string;
  durationHrs: number;
  durationHrsWeekday: number | null;
  durationHrsWeekend: number | null;
  durationHrsHoliday: number | null;
};

type Staff = {
  id: string;
  name: string;
  loginStatus: StaffLoginStatus;
  loginUserId: string | null;
  initials: string;
  employmentTypeId: string;
  employmentTypeName: string;
  ftePercentage: number;
  /** Card #71: fixed hours per pay period; null = unchecked. Only for types that allow fixed hours. */
  fixedHoursPerPp: number | null;
  availabilityRules: AvailabilityRule[];
  eligibleShiftTypeIds: string[];
  shiftEligibilityRules: ShiftEligibilityRuleData[];
  shiftMinimumTargets: ShiftMinimumTargetData[];
  standingCommitments: StandingCommitmentData[];
  shiftOverrides: ShiftOverrideData[];
  allocations: AllocationRow[]; // card #1327
  /** Card #206: the version of each rule list above, as the server computed it for exactly that copy. */
  ruleVersions: RuleVersions;
  specialQualifications: string[];
  isActive: boolean;
  isAutoScheduled: boolean;
  sortOrder: number;
};

type DefaultAvailabilityRule = WhenFields & {
  type: string;
  strength: string;
};

type EmploymentType = {
  id: string;
  name: string;
  defaultIsAutoScheduled: boolean;
  defaultFtePercentage: number;
  /** Card #71: the type's settings — what it means is never read from its name. */
  usesFtePercentage: boolean;
  allowsFixedHours: boolean;
  defaultEligibleShiftTypeIds: string[];
  defaultAvailabilityRules: DefaultAvailabilityRule[];
};

type ShiftTypeInfo = {
  id: string;
  code: string;
  name: string;
  color: string;
  category: string;
  isLeave: boolean;
  isOffShift: boolean;
  autoSchedulable: boolean;
  defaultHours: number; // weekday hours
  defaultHoursWeekend: number; // 0 = does not accrue weekend hours
  defaultHoursHoliday: number; // 0 = does not accrue holiday hours
  shareLimit: boolean;
  shareWithShiftId: string | null;
  distributeBy: string | null;
  sortOrder: number;
};

type Props = {
  canEdit: boolean;
  canEditUsers: boolean;
  canSeeWorked: boolean;
  logins: LoginRow[];
  staff: Staff[];
  employmentTypes: EmploymentType[];
  allShiftTypes: ShiftTypeInfo[];
};

type UndoAction = {
  label: string;
  execute: () => Promise<void>;
};

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_INDICES = [0, 1, 2, 3, 4, 5, 6];
const DAY_SHORT = ["S", "M", "T", "W", "T", "F", "S"];

// Does a rule land on weekday `d`? Honors the full WHEN weekday set (multi-day
// rules cover every selected weekday, not just the back-projected legacy one;
// [] = any day). Used by the collapsed-card preview grid.
function ruleCoversDay(r: AvailabilityRule, d: number): boolean {
  const days = ruleToWhen(r).daysOfWeek;
  return days.length === 0 || days.includes(d);
}

function hasBaseRule(rules: AvailabilityRule[], dayOfWeek: number): boolean {
  return rules.some((r) => r.type === "available" && ruleCoversDay(r, dayOfWeek));
}

// A "plain" rule is the trivial available/hard/unconditioned single-weekday
// every-occurrence rule that the quick-toggle row manages. Everything else
// (multi-day, ordinal, pp-week, cycle, preference, off, or conditioned) is an
// advanced rule shown/edited in the rule list. Routed through the WHEN model so
// an explicit picker rule with a back-projected legacy pattern="every" is still
// correctly recognized as advanced (and never hidden or clobbered by the toggle).
function isPlainRule(r: AvailabilityRule): boolean {
  return (
    r.type === "available" &&
    r.strength === "rule" &&
    !r.conditionStaffId &&
    isPlainWeekdayWhen(ruleToWhen(r))
  );
}

function hasAdvancedRule(rules: AvailabilityRule[], dayOfWeek: number): boolean {
  return rules.some((r) => ruleCoversDay(r, dayOfWeek) && !isPlainRule(r));
}

function UndoToast({ action, onUndo, onDismiss }: { action: UndoAction; onUndo: () => void; onDismiss: () => void }) {
  useEscape(onDismiss);
  return (
    <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 bg-slate-700 border border-slate-600 rounded-lg px-4 py-2.5 shadow-xl">
      <span className="text-sm text-slate-200">{action.label}</span>
      <button onClick={onUndo} className="px-3 py-1 text-sm font-medium bg-blue-600 hover:bg-blue-500 rounded transition-colors">
        Undo
      </button>
      <button onClick={onDismiss} className={buttonClass("secondary", "icon")} aria-label="Dismiss" title="Dismiss">×</button>
    </div>
  );
}

function FieldRow({ label, description, children }: { label: string; description?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between py-2.5 gap-4">
      <div className="min-w-0">
        <div className="text-sm text-slate-200">{label}</div>
        {description && <div className="text-xs text-slate-500 mt-0.5">{description}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function AvailabilityEditor({
  rules,
  onChange,
  allStaff,
  currentStaffId,
}: {
  rules: AvailabilityRule[];
  onChange: (rules: AvailabilityRule[]) => void;
  allStaff: { id: string; initials: string }[];
  currentStaffId: string;
}) {
  function toggleDay(d: number) {
    // Only manage the plain single-day rules; advanced rules (multi-day,
    // ordinal, preference, off, conditioned) for this weekday are left intact.
    const plainForDay = rules.filter((r) => isPlainRule(r) && ruleCoversDay(r, d));
    if (plainForDay.length > 0) {
      onChange(rules.filter((r) => !(isPlainRule(r) && ruleCoversDay(r, d))));
    } else {
      onChange([...rules, { type: "available", strength: "rule", ...whenToColumns({ daysOfWeek: [d], kind: "every" }) }]);
    }
  }

  const advancedRules = rules.filter((r) => !isPlainRule(r));

  function updateRuleAtIndex(globalIndex: number, updates: Partial<AvailabilityRule>) {
    onChange(rules.map((r, i) => (i === globalIndex ? { ...r, ...updates } : r)));
  }

  function removeRuleAtIndex(globalIndex: number) {
    onChange(rules.filter((_, i) => i !== globalIndex));
  }

  function addAdvancedRule() {
    onChange([...rules, { type: "available", strength: "preference", ...whenToColumns({ daysOfWeek: [1], kind: "every" }) }]);
  }

  const otherStaff = allStaff.filter((p) => p.id !== currentStaffId);

  return (
    <div className="space-y-3">
      {/* Layer 1: Quick day toggles */}
      <div>
        <div className="text-[10px] uppercase tracking-wider text-slate-600 mb-1.5">Working days</div>
        <div className="flex gap-1">
          {DAY_INDICES.map((d) => {
            // Lit state reflects only the plain rule the toggle manages, so the
            // lit state and the click action stay consistent. But an advanced
            // rule (available/unavailable/preference/conditioned) covering this
            // day lives in the list below and would otherwise be invisible here
            // — flag it with an amber dot (mirroring the roster grid) so the
            // toggle never reads as a plain on/off when a rule is also in play.
            const active = rules.some((r) => isPlainRule(r) && ruleCoversDay(r, d));
            const adv = hasAdvancedRule(rules, d);
            return (
              <button
                key={d}
                onClick={() => toggleDay(d)}
                title={adv ? `${DAY_LABELS[d]} is also governed by a rule below — see Rules` : undefined}
                className={[
                  "relative w-10 h-8 text-xs rounded font-medium transition-colors",
                  active ? "bg-blue-600/50 text-blue-200 border border-blue-500/50" : "bg-slate-700 text-slate-500 border border-slate-600",
                  adv ? "ring-1 ring-amber-400/40" : "",
                  "hover:brightness-125",
                ].join(" ")}
              >
                {DAY_LABELS[d]}
                {adv && <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-amber-400" />}
              </button>
            );
          })}
        </div>
        <div className="text-[10px] text-slate-600 mt-1">
          Click to toggle basic availability. <span className="text-amber-400/80">Amber dot</span> = a rule below also covers that day. Use rules for advanced scheduling.
        </div>
      </div>

      {/* Layer 2: Advanced rules */}
      <div>
        <div className="text-[10px] uppercase tracking-wider text-slate-600 mb-1.5">
          Rules {advancedRules.length > 0 && `(${advancedRules.length})`}
        </div>

        {rules.length === 0 && (
          <div className="text-xs text-slate-600 italic py-2">No availability set. Toggle days above or add a rule.</div>
        )}

        <div className="space-y-1.5">
          {rules.map((rule, globalIdx) => {
            if (isPlainRule(rule)) return null;

            const condName = rule.conditionStaffId
              ? otherStaff.find((p) => p.id === rule.conditionStaffId)?.initials ?? "?"
              : null;

            return (
              <div key={globalIdx} className="bg-slate-700/30 border border-slate-600/50 rounded-lg p-3 space-y-2">
                {/* Status + remove */}
                <div className="flex items-center gap-1.5 flex-wrap text-xs">
                  <select
                    className={[
                      "bg-slate-700 border border-slate-600 rounded px-1.5 py-1 text-xs font-medium",
                      rule.type === "available" ? "text-emerald-400" : "text-red-400",
                    ].join(" ")}
                    value={rule.type}
                    onChange={(e) => updateRuleAtIndex(globalIdx, { type: e.target.value })}
                  >
                    <option value="available">Available</option>
                    <option value="unavailable">Not available</option>
                  </select>
                  <button
                    onClick={() => removeRuleAtIndex(globalIdx)}
                    className={`${buttonClass("danger", "small")} ml-auto`}
                    aria-label="Remove rule"
                    title="Remove rule"
                  >
                    Remove
                  </button>
                </div>

                {/* When (unified recurrence) */}
                <RecurrencePicker
                  value={ruleToWhen(rule)}
                  onChange={(w) => updateRuleAtIndex(globalIdx, { ...whenToColumns(w) })}
                />

                {/* Enforcement */}
                <div className="flex items-center gap-1.5 text-xs pl-1">
                  <span className="text-slate-500">Enforcement:</span>
                  <select
                    className="bg-slate-700 border border-slate-600 rounded px-1.5 py-1 text-xs text-slate-300"
                    value={rule.strength}
                    onChange={(e) => updateRuleAtIndex(globalIdx, { strength: e.target.value })}
                  >
                    <option value="rule">Hard rule — auto-scheduler must follow</option>
                    <option value="preference">Soft preference — auto-scheduler will try</option>
                  </select>
                </div>

                {/* Condition */}
                <div className="flex items-center gap-1.5 text-xs pl-1">
                  <span className="text-slate-500">Condition:</span>
                  <select
                    className="bg-slate-700 border border-slate-600 rounded px-1.5 py-1 text-xs text-slate-300"
                    value={rule.conditionStaffId ?? ""}
                    onChange={(e) => {
                      const pid = e.target.value || null;
                      updateRuleAtIndex(globalIdx, {
                        conditionStaffId: pid,
                        conditionType: pid ? (rule.conditionType ?? "not_working") : null,
                      });
                    }}
                  >
                    <option value="">Always (no condition)</option>
                    {otherStaff.map((p) => (
                      <option key={p.id} value={p.id}>Only when {p.initials}...</option>
                    ))}
                  </select>
                  {rule.conditionStaffId && (
                    <select
                      className="bg-slate-700 border border-slate-600 rounded px-1.5 py-1 text-xs text-slate-300"
                      value={rule.conditionType ?? "not_working"}
                      onChange={(e) => updateRuleAtIndex(globalIdx, { conditionType: e.target.value })}
                    >
                      <option value="not_working">is not working</option>
                      <option value="working">is working</option>
                    </select>
                  )}
                </div>

                {/* Human-readable summary */}
                <div className="text-[10px] text-slate-500 italic border-t border-slate-600/30 pt-1.5 mt-1">
                  {rule.type === "available" ? (rule.strength === "preference" ? "Prefers to work" : "Works") : (rule.strength === "preference" ? "Prefers not to work" : "Cannot work")}
                  {": "}{describeWhen(ruleToWhen(rule))}
                  {condName && `, only when ${condName} ${rule.conditionType === "working" ? "is" : "is not"} working`}
                  .
                </div>
              </div>
            );
          })}
        </div>

        <button
          onClick={addAdvancedRule}
          className="mt-2 px-3 py-1.5 text-xs bg-slate-700 hover:bg-slate-600 border border-slate-600 rounded transition-colors text-slate-300"
        >
          + Add rule
        </button>
      </div>
    </div>
  );
}

// Per-staff weekday/weekend/holiday shift-hour override. Empty input = use the
// shift's default for that day type; when all day types equal the shift's
// defaults the override is cleared. A UI-created row writes explicit values
// (durationHrs mirrors the weekday value as the legacy fallback). Weekend and
// holiday fields only show for shifts that accrue hours on those days (0 default
// == "does not count", the model that replaced the old countsOnWeekend flag).
function ShiftHoursOverrideEditor({
  shiftType,
  override,
  onChange,
}: {
  shiftType: ShiftTypeInfo;
  override: ShiftOverrideData | undefined;
  onChange: (o: ShiftOverrideData | undefined) => void;
}) {
  const defWd = shiftType.defaultHours;
  const defWe = shiftType.defaultHoursWeekend;
  const defHol = shiftType.defaultHoursHoliday;
  const countsWeekend = defWe > 0;
  const countsHoliday = defHol > 0;
  const weekday = override ? (override.durationHrsWeekday ?? override.durationHrs) : null;
  const weekend = override ? (override.durationHrsWeekend ?? override.durationHrs) : null;
  const holiday = override ? (override.durationHrsHoliday ?? override.durationHrsWeekend ?? override.durationHrs) : null;

  function commit(nextWeekday: number | null, nextWeekend: number | null, nextHoliday: number | null) {
    const wd = nextWeekday ?? defWd;
    // Shifts that don't accrue weekend/holiday hours keep those at 0; otherwise
    // each value defaults to the shift's own per-day-type hours.
    const we = countsWeekend ? (nextWeekend ?? defWe) : 0;
    const hol = countsHoliday ? (nextHoliday ?? defHol) : 0;
    if (wd === defWd && we === defWe && hol === defHol) { onChange(undefined); return; }
    onChange({
      shiftTypeId: shiftType.id,
      durationHrs: wd,
      durationHrsWeekday: wd,
      durationHrsWeekend: we,
      durationHrsHoliday: hol,
    });
  }

  const inputCls = "w-20 bg-slate-700 text-slate-200 rounded px-1.5 py-0.5 border border-slate-600 text-xs";

  return (
    <div className="flex items-center gap-3 flex-wrap">
      <label className="flex items-center gap-1 text-xs text-slate-400">
        {countsWeekend || countsHoliday ? "Weekday" : "Hours"}
        <DecimalField
          aria-label="Weekday hours"
          min={0}
          decimals={2}
          value={weekday}
          placeholder={String(defWd)}
          onValueChange={(v) => commit(v, weekend, holiday)}
          className={inputCls}
        />
      </label>
      {countsWeekend && (
        <label className="flex items-center gap-1 text-xs text-slate-400">
          Weekend
          <DecimalField
          aria-label="Weekend hours"
          min={0}
          decimals={2}
          value={weekend}
          placeholder={String(defWe)}
          onValueChange={(v) => commit(weekday, v, holiday)}
          className={inputCls}
        />
        </label>
      )}
      {countsHoliday && (
        <label className="flex items-center gap-1 text-xs text-slate-400">
          Holiday
          <DecimalField
          aria-label="Holiday hours"
          min={0}
          decimals={2}
          value={holiday}
          placeholder={String(defHol)}
          onValueChange={(v) => commit(weekday, weekend, v)}
          className={inputCls}
        />
        </label>
      )}
      {override && (
        <button onClick={() => onChange(undefined)} className={buttonClass("danger", "small")}>reset</button>
      )}
    </div>
  );
}

// Card #188: what each eligibility rule combination does, in the scheduler's terms.
function eligibilityRuleHint(type: string, strength: string): string {
  const prefer = strength === "preference";
  if (type === "ineligible") return prefer ? "Avoided on these days, still allowed when needed." : "Never on these days.";
  return prefer ? "Favored on these days; other days stay allowed." : "Only on these days.";
}

function ShiftEligibilityEditor({
  shiftType,
  rules,
  minimumTarget,
  onRulesChange,
  onMinimumChange,
}: {
  shiftType: ShiftTypeInfo;
  rules: ShiftEligibilityRuleData[];
  minimumTarget: ShiftMinimumTargetData | undefined;
  onRulesChange: (rules: ShiftEligibilityRuleData[]) => void;
  onMinimumChange: (target: ShiftMinimumTargetData | undefined) => void;
}) {
  function addRule() {
    onRulesChange([...rules, { shiftTypeId: shiftType.id, type: "eligible", strength: "rule", ...whenToColumns({ daysOfWeek: [1], kind: "every" }) }]);
  }

  function updateRule(idx: number, updates: Partial<ShiftEligibilityRuleData>) {
    onRulesChange(rules.map((r, i) => (i === idx ? { ...r, ...updates } : r)));
  }

  function removeRule(idx: number) {
    onRulesChange(rules.filter((_, i) => i !== idx));
  }

  return (
    <div className="mt-2 space-y-2 pl-2 border-l-2 border-slate-700">
      <div className="text-[10px] uppercase tracking-wider text-slate-600">Eligibility rules</div>
      {rules.map((rule, idx) => (
        <div key={idx} className="bg-slate-700/30 border border-slate-600/50 rounded-lg p-2.5 space-y-2">
          <div className="flex items-center gap-1.5 text-xs flex-wrap">
            <select
              value={rule.type}
              onChange={(e) => updateRule(idx, { type: e.target.value })}
              className="bg-slate-700 text-slate-200 rounded px-1.5 py-0.5 border border-slate-600"
            >
              <option value="eligible">eligible</option>
              <option value="ineligible">ineligible</option>
            </select>
            <select
              value={rule.strength}
              onChange={(e) => updateRule(idx, { strength: e.target.value })}
              className="bg-slate-700 text-slate-200 rounded px-1.5 py-0.5 border border-slate-600"
            >
              <option value="rule">Hard</option>
              <option value="preference">Prefer</option>
            </select>
            <button onClick={() => removeRule(idx)} className={`${buttonClass("danger", "small")} ml-auto`} aria-label="Remove this rule" title="Remove this rule">Remove</button>
          </div>
          <RecurrencePicker
            value={ruleToWhen(rule)}
            onChange={(w) => updateRule(idx, { ...whenToColumns(w) })}
          />
          <div className="text-[10px] text-slate-500">{eligibilityRuleHint(rule.type, rule.strength)}</div>
        </div>
      ))}
      <button onClick={addRule} className={buttonClass("secondary", "small")}>+ Add rule</button>

      <div className="pt-2 border-t border-slate-700/50">
        <div className="text-[10px] uppercase tracking-wider text-slate-600 mb-1">Count target</div>
        <FrequencyPicker
          shiftTypeId={shiftType.id}
          target={minimumTarget}
          onChange={onMinimumChange}
        />
      </div>
    </div>
  );
}

// Master "Override shift hours" toggle → per-staff, per-shift hours by day type.
// Off (no overrides) keeps the standard shift hours; on reveals an hours editor
// for each shift this staff member is eligible for. Turning it off clears every
// override. The list deliberately ignores autoSchedulable: manually-assigned
// shifts (CARD/ICU dedicated columns) accrue hours too, and an override keeps
// counting in every hour total whether or not the shift is auto-schedulable —
// so any shift with an existing override row is ALWAYS listed, even if the
// staff's eligibility was since removed (an active override must never be
// invisible or uneditable). Off-shifts carry no hours and stay excluded.
function ShiftHoursOverrideSection({ ep, allShiftTypes, updateField }: {
  ep: Staff;
  allShiftTypes: ShiftTypeInfo[];
  updateField: (id: string, field: keyof Staff, value: unknown) => void;
}) {
  const eligibleShifts = allShiftTypes.filter(
    (st) => !st.isOffShift &&
      (ep.eligibleShiftTypeIds.includes(st.id) || ep.shiftOverrides.some((o) => o.shiftTypeId === st.id)),
  );
  const [enabled, setEnabled] = useState(ep.shiftOverrides.length > 0);

  function setOverride(stId: string, next: ShiftOverrideData | undefined) {
    const others = ep.shiftOverrides.filter((o) => o.shiftTypeId !== stId);
    updateField(ep.id, "shiftOverrides", next ? [...others, next] : others);
  }

  function toggle(on: boolean) {
    setEnabled(on);
    // Turning the override off discards any custom hours so the staff reverts to
    // the shift-type defaults.
    if (!on && ep.shiftOverrides.length > 0) updateField(ep.id, "shiftOverrides", []);
  }

  return (
    <div className="py-2.5 border-t border-slate-700/50">
      <label className="flex items-center gap-2 text-sm text-slate-200 cursor-pointer">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => toggle(e.target.checked)}
          className="rounded border-slate-600 w-4 h-4"
        />
        Override shift hours
      </label>
      <div className="text-xs text-slate-500 mt-1">
        Set custom hours per shift for this staff member, by day type. Leave a field blank to use the shift&apos;s default.
      </div>
      {enabled && (
        eligibleShifts.length === 0 ? (
          <div className="text-xs text-slate-500 mt-2 italic">Mark this staff member eligible for shifts above first.</div>
        ) : (
          <div className="mt-2 space-y-1.5">
            {eligibleShifts.map((st) => {
              const override = ep.shiftOverrides.find((o) => o.shiftTypeId === st.id);
              return (
                <div key={st.id} className="flex items-center gap-3 flex-wrap">
                  <span className="text-xs font-bold w-12 shrink-0" style={{ color: st.color }} title={st.name}>{st.code}</span>
                  <ShiftHoursOverrideEditor
                    shiftType={st}
                    override={override}
                    onChange={(o) => setOverride(st.id, o)}
                  />
                </div>
              );
            })}
          </div>
        )
      )}
    </div>
  );
}

function EligibleShiftsSection({ ep, allShiftTypes, updateField }: {
  ep: Staff;
  allShiftTypes: ShiftTypeInfo[];
  updateField: (id: string, field: keyof Staff, value: unknown) => void;
}) {
  const [expandedShifts, setExpandedShifts] = useState<Set<string>>(new Set());
  const workShifts = allShiftTypes.filter((st) => !st.isLeave && st.autoSchedulable);
  const leaveShifts = allShiftTypes.filter((st) => st.isLeave && st.autoSchedulable);

  function toggleEligible(stId: string) {
    const isEligible = ep.eligibleShiftTypeIds.includes(stId);
    const hasRules = ep.shiftEligibilityRules.some((r) => r.shiftTypeId === stId);
    if (isEligible) {
      const next = ep.eligibleShiftTypeIds.filter((id) => id !== stId);
      updateField(ep.id, "eligibleShiftTypeIds", next);
      if (hasRules) {
        updateField(ep.id, "shiftEligibilityRules", ep.shiftEligibilityRules.filter((r) => r.shiftTypeId !== stId));
        updateField(ep.id, "shiftMinimumTargets", ep.shiftMinimumTargets.filter((t) => t.shiftTypeId !== stId));
      }
    } else {
      updateField(ep.id, "eligibleShiftTypeIds", [...ep.eligibleShiftTypeIds, stId]);
    }
  }

  function renderShiftButton(st: ShiftTypeInfo) {
    const isEligible = ep.eligibleShiftTypeIds.includes(st.id);
    const hasRules = ep.shiftEligibilityRules.some((r) => r.shiftTypeId === st.id);
    const hasMin = ep.shiftMinimumTargets.some((t) => t.shiftTypeId === st.id);
    const isExpanded = expandedShifts.has(st.id);
    const rulesForShift = ep.shiftEligibilityRules.filter((r) => r.shiftTypeId === st.id);
    const minTarget = ep.shiftMinimumTargets.find((t) => t.shiftTypeId === st.id);

    return (
      <div key={st.id} className="space-y-0">
        <div className="flex items-center gap-1">
          <button
            onClick={() => toggleEligible(st.id)}
            className={`px-2 py-0.5 text-xs font-bold rounded transition-colors border ${isEligible ? "" : "opacity-30"}`}
            style={{
              backgroundColor: isEligible ? st.color + "25" : undefined,
              color: st.color,
              borderColor: isEligible ? st.color + "50" : "transparent",
            }}
            title={st.name}
          >
            {st.code}
          </button>
          {isEligible && (
            <button
              onClick={() => setExpandedShifts((prev) => {
                const next = new Set(prev);
                if (next.has(st.id)) next.delete(st.id); else next.add(st.id);
                return next;
              })}
              className={buttonClass("secondary", "icon")}
              aria-label="Configure eligibility rules"
              title="Configure eligibility rules"
            >
              {hasRules || hasMin ? (
                <span className="text-amber-500">{isExpanded ? "▾" : "▸"}</span>
              ) : (
                <span>{isExpanded ? "▾" : "▸"}</span>
              )}
            </button>
          )}
          {isEligible && (hasRules || hasMin) && !isExpanded && (
            <span className="text-[10px] text-slate-500">
              {rulesForShift.length > 0 && `${rulesForShift.length} rule${rulesForShift.length > 1 ? "s" : ""}`}
              {hasRules && hasMin && ", "}
              {hasMin && describeFrequency(minTarget! as ShiftMinTarget)}
            </span>
          )}
        </div>
        {isExpanded && isEligible && (
          <ShiftEligibilityEditor
            shiftType={st}
            rules={rulesForShift}
            minimumTarget={minTarget}
            onRulesChange={(newRules) => {
              const others = ep.shiftEligibilityRules.filter((r) => r.shiftTypeId !== st.id);
              updateField(ep.id, "shiftEligibilityRules", [...others, ...newRules]);
            }}
            onMinimumChange={(newTarget) => {
              const others = ep.shiftMinimumTargets.filter((t) => t.shiftTypeId !== st.id);
              updateField(ep.id, "shiftMinimumTargets", newTarget ? [...others, newTarget] : others);
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="py-2.5">
      <div className="text-sm text-slate-200 mb-1">Auto-schedule these shifts</div>
      <div className="text-xs text-slate-500 mb-2">Toggle shifts to auto-schedule. Click ▸ to add rules or minimums.</div>
      <div className="space-y-2">
        <div>
          <div className="text-[10px] uppercase tracking-wider text-slate-600 mb-1">Work</div>
          <div className="space-y-1.5">{workShifts.map(renderShiftButton)}</div>
        </div>
        {leaveShifts.length > 0 && (
          <div>
            <div className="text-[10px] uppercase tracking-wider text-slate-600 mb-1">Leave</div>
            <div className="space-y-1.5">{leaveShifts.map(renderShiftButton)}</div>
          </div>
        )}
      </div>
    </div>
  );
}

function StandingCommitmentsEditor({
  commitments,
  allShiftTypes,
  onChange,
}: {
  commitments: StandingCommitmentData[];
  allShiftTypes: ShiftTypeInfo[];
  onChange: (next: StandingCommitmentData[]) => void;
}) {
  const schedulableShifts = allShiftTypes.filter((st) => st.autoSchedulable);

  function update(idx: number, patch: Partial<StandingCommitmentData>) {
    onChange(commitments.map((c, i) => (i === idx ? { ...c, ...patch } : c)));
  }
  function remove(idx: number) {
    onChange(commitments.filter((_, i) => i !== idx));
  }
  function add() {
    const first = schedulableShifts[0];
    if (!first) return;
    // Default: any-day weekly (the common "standing days" shape).
    onChange([
      ...commitments,
      {
        shiftTypeId: first.id,
        notes: "",
        whenKind: "every",
        whenDays: [],
        whenPpWeek: null,
        whenOrds: [],
        whenCycleUnit: null,
        whenCycleN: null,
        whenCycleOffset: null,
      },
    ]);
  }

  return (
    <div className="space-y-2">
      {commitments.length === 0 && (
        <div className="text-xs text-slate-600 italic">
          None. The auto-scheduler pre-assigns standing commitments before filling other shifts.
        </div>
      )}
      <div className="space-y-1.5">
        {commitments.map((c, idx) => {
          const code = schedulableShifts.find((s) => s.id === c.shiftTypeId)?.code ?? "?";
          return (
            <div key={idx} className="bg-slate-700/30 border border-slate-600/50 rounded-lg p-3 space-y-2">
              <div className="flex items-center gap-1.5 flex-wrap text-xs">
                <span className="text-slate-400">Always work</span>
                <select
                  className="bg-slate-700 border border-slate-600 rounded px-1.5 py-1 text-xs font-medium text-blue-300"
                  value={c.shiftTypeId}
                  onChange={(e) => update(idx, { shiftTypeId: e.target.value })}
                >
                  {schedulableShifts.map((st) => (
                    <option key={st.id} value={st.id}>{st.code}</option>
                  ))}
                </select>
                <button
                  onClick={() => remove(idx)}
                  className={`${buttonClass("danger", "small")} ml-auto`}
                  aria-label="Remove commitment"
                  title="Remove commitment"
                >
                  Remove
                </button>
              </div>
              <RecurrencePicker
                allowAnyDay
                value={standingToWhen(c)}
                onChange={(w) => update(idx, { ...whenToColumns(w) })}
              />
              <input
                type="text"
                value={c.notes ?? ""}
                onChange={(e) => update(idx, { notes: e.target.value })}
                placeholder="Notes (optional)"
                className="w-full bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-300 placeholder:text-slate-600"
              />
              <div className="text-[10px] text-slate-500 italic border-t border-slate-600/30 pt-1.5 mt-1">
                Pre-assigns {code}: {describeWhen(standingToWhen(c))}.
              </div>
            </div>
          );
        })}
      </div>
      <button
        onClick={add}
        disabled={schedulableShifts.length === 0}
        className="mt-1 px-3 py-1.5 text-xs bg-slate-700 hover:bg-slate-600 border border-slate-600 rounded transition-colors text-slate-300 disabled:opacity-40"
      >
        + Add commitment
      </button>
    </div>
  );
}

/** Card #206: the page's row for a person the server just created (POST /api/staff's response). */
type CreatedStaff = {
  id: string; name: string; initials: string; employmentTypeId: string; employmentType?: { name: string } | null;
  ftePercentage?: number | null; fixedHoursPerPp?: number | null; availabilityRules?: AvailabilityRule[];
  eligibleShifts?: { shiftTypeId: string }[]; specialQualifications?: string[]; isActive: boolean;
  isAutoScheduled?: boolean; sortOrder: number; ruleVersions?: RuleVersions;
};
function staffFromCreated(created: CreatedStaff, typeName: string): Staff {
  return {
    id: created.id,
    name: created.name,
    loginStatus: "none", // logins are created on demand ("Create login")
    loginUserId: null,
    initials: created.initials,
    employmentTypeId: created.employmentTypeId,
    employmentTypeName: created.employmentType?.name ?? typeName,
    ftePercentage: created.ftePercentage ?? 0,
    fixedHoursPerPp: created.fixedHoursPerPp ?? null,
    availabilityRules: (created.availabilityRules ?? []).map((ar: AvailabilityRule) => ({
      type: ar.type,
      strength: ar.strength,
      conditionStaffId: ar.conditionStaffId,
      conditionType: ar.conditionType,
      whenKind: ar.whenKind,
      whenDays: ar.whenDays,
      whenPpWeek: ar.whenPpWeek,
      whenOrds: ar.whenOrds,
      whenCycleUnit: ar.whenCycleUnit,
      whenCycleN: ar.whenCycleN,
      whenCycleOffset: ar.whenCycleOffset,
    })),
    eligibleShiftTypeIds: (created.eligibleShifts ?? []).map((es: { shiftTypeId: string }) => es.shiftTypeId),
    shiftEligibilityRules: [],
    shiftMinimumTargets: [],
    standingCommitments: [],
    shiftOverrides: [],
    allocations: [],
    ruleVersions: created.ruleVersions ?? {},
    specialQualifications: created.specialQualifications ?? [],
    isActive: created.isActive,
    isAutoScheduled: created.isAutoScheduled ?? true,
    sortOrder: created.sortOrder,
  };
}

export function StaffPage({ canEdit, canEditUsers, canSeeWorked, logins: initialLogins, staff: initial, employmentTypes, allShiftTypes }: Props) {
  const [staff, setStaff] = useState(initial);
  // Card #25: the last SAVED version of each row (not the page-load props, not the draft).
  // Cancel and the failure/Undo paths restore from here, so a save earlier in the same visit
  // is what Cancel goes back to. Read only in handlers, so a ref (no re-render needed).
  const savedRows = useRef(new SavedRows<Staff>(initial));
  const remember = (p: Staff) => savedRows.current.remember(p);
  // Live login list (users:edit only). Badges derive from it so a link change in the edit
  // window shows at once and isn't undone by the staff Cancel/Undo (which restore rows).
  const [logins, setLogins] = useState<LoginRow[]>(initialLogins);
  // Last SAVED active state per staff member (not the page-load props, not the draft).
  const [savedActive, setSavedActive] = useState(() => initSavedActive(initial));
  const markSaved = (e: SavedActiveEvent) => setSavedActive((cur) => applySavedActive(cur, e));
  function loginFor(p: Staff): { status: StaffLoginStatus; loginUserId: string | null } {
    if (!canEditUsers) return { status: p.loginStatus, loginUserId: p.loginUserId };
    const u = logins.find((l) => l.staffId === p.id) ?? null;
    return { status: staffLoginStatusFromClient(u), loginUserId: u?.id ?? null };
  }
  // Mirror the server's Rule 2 locally after a staff deactivate/delete: a real login is
  // unlinked, a never-completed shell is deleted.
  function detachLocal(staffId: string) {
    setLogins((cur) => cur.filter((u) => !(u.staffId === staffId && u.isShell)).map((u) => (u.staffId === staffId ? { ...u, staffId: null } : u)));
  }
  const [editingId, setEditingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [showInactive, setShowInactive] = useState(false);
  const [undo, setUndo] = useState<UndoAction | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  function pushUndo(action: UndoAction) {
    if (timerRef.current) clearTimeout(timerRef.current);
    setUndo(action);
    timerRef.current = setTimeout(() => setUndo(null), 8000);
  }

  async function executeUndo() {
    if (!undo) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    const action = undo;
    setUndo(null);
    await action.execute();
  }

  function dismissUndo() {
    if (timerRef.current) clearTimeout(timerRef.current);
    setUndo(null);
  }

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const editingStaff = editingId ? staff.find((p) => p.id === editingId) ?? null : null;

  function updateField(id: string, field: keyof Staff, value: unknown) {
    setStaff((prev) => prev.map((p) => p.id === id ? { ...p, [field]: value } : p));
  }

  // Card #71: what a person's type means comes from its settings, never its name.
  function typeOf(p: Staff): EmploymentType | undefined {
    return employmentTypes.find((t) => t.id === p.employmentTypeId);
  }
  function fteColumnLabel(p: Staff): string {
    const t = typeOf(p);
    if (t?.usesFtePercentage) return p.ftePercentage % 1 === 0 ? p.ftePercentage.toFixed(1) : String(p.ftePercentage);
    if (t?.allowsFixedHours && p.fixedHoursPerPp != null) return `${p.fixedHoursPerPp} h`;
    return "—";
  }
  // Card #1327: a person as "Allocated time" sees them (no FTE when their type has none).
  function allocatedPerson(p: Staff): AllocatedPerson {
    return { id: p.id, fte: typeOf(p)?.usesFtePercentage ? p.ftePercentage : null, allocations: p.allocations };
  }
  function allocationsOk(p: Staff): boolean {
    return !typeOf(p)?.usesFtePercentage || draftProblem(p.allocations, allShiftTypes) === null;
  }
  // Checked fixed hours must carry a valid number before Save (the API refuses it otherwise).
  function fixedHoursOk(p: Staff): boolean {
    return !typeOf(p)?.allowsFixedHours || p.fixedHoursPerPp == null || isValidFixedHours(p.fixedHoursPerPp);
  }

  function changeEmploymentType(id: string, newTypeId: string) {
    const et = employmentTypes.find((t) => t.id === newTypeId);
    if (!et) return;
    setStaff((prev) => prev.map((p) => p.id === id ? {
      ...p,
      employmentTypeId: et.id,
      employmentTypeName: et.name,
      isAutoScheduled: et.defaultIsAutoScheduled,
      // Card #71: a type without an FTE % stores 0; fixed hours start unchecked on a type change.
      ftePercentage: et.usesFtePercentage ? et.defaultFtePercentage : 0,
      fixedHoursPerPp: null,
      eligibleShiftTypeIds: et.defaultEligibleShiftTypeIds,
      availabilityRules: et.defaultAvailabilityRules.map((r) => ({
        type: r.type,
        strength: r.strength,
        whenKind: r.whenKind,
        whenDays: r.whenDays,
        whenPpWeek: r.whenPpWeek,
        whenOrds: r.whenOrds,
        whenCycleUnit: r.whenCycleUnit,
        whenCycleN: r.whenCycleN,
        whenCycleOffset: r.whenCycleOffset,
      })),
    } : p));
  }

  const cancelEdit = useCallback(() => {
    if (!editingId) return;
    const orig = savedRows.current.get(editingId);
    if (orig) setStaff((prev) => prev.map((p) => p.id === editingId ? orig : p));
    setEditingId(null);
  }, [editingId]);
  useEscape(cancelEdit);

  // Card #75: every staff PUT sends the shift list it started from (`base`), so the server applies
  // only this page's changes — a shift turned on in Settings meanwhile is never reverted. The saved
  // row then takes the server's list. A 409 ("reload") is shown, nothing changes locally.
  // Also returns the eligibility diff the server applied, so Undo reverses exactly this save.
  // Card #206: only the rule lists in `patch` are sent, each with the version of the copy the page
  // holds (`held`); the server refuses (409) a list changed elsewhere since. The returned row keeps
  // every version next to the contents it belongs to (afterRulesSave), and `sent` is this save's
  // mask for its Undo.
  // Card #223: `deactivationId` when this save deactivated the person and unlinked a real login.
  async function putStaff(body: Staff, base: readonly string[], patch: RulesPatch, held: Staff): Promise<{ row: Staff; applied: ListApplied; sent: RuleKey[]; deactivationId?: string } | null> {
    const res = await fetch("/api/staff", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...withoutRules(body), ...patch.lists, ruleBases: patch.ruleBases, eligibleShiftTypeIdsBase: base }),
    }).catch(() => null);
    if (!res?.ok) {
      const why = await res?.json().catch(() => null) as { error?: string; reason?: string } | null | undefined;
      if (res?.status === 409 || why?.reason === "allocation") alert(why?.error ?? "This staff member was changed elsewhere. Reload the page and try again.");
      return null;
    }
    const saved = await res.json().catch(() => null) as { eligibleShifts?: { shiftTypeId: string }[]; eligibleShiftTypeIdsApplied?: unknown; ruleVersions?: RuleVersions; deactivationId?: unknown } | null;
    const ids = saved?.eligibleShifts?.map((e) => e.shiftTypeId);
    const next = ids ? { ...body, eligibleShiftTypeIds: ids } : body;
    const row = afterRulesSave(next, held, patch.sent, saved?.ruleVersions);
    const deactivationId = typeof saved?.deactivationId === "string" ? saved.deactivationId : undefined;
    return { row, applied: appliedDiff(saved?.eligibleShiftTypeIdsApplied, body.eligibleShiftTypeIds, base, row.eligibleShiftTypeIds), sent: patch.sent, deactivationId };
  }

  // Cards #220/#223: undo a remove or a deactivation from the record the server kept.
  async function fetchRestore(removalId: string): Promise<RestoreOutcome<Staff>> {
    const res = await fetch("/api/staff/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ removalId }),
    }).catch(() => null);
    if (res?.ok) return { ok: true, row: await res.json() as Staff };
    const msg = res?.status === 409 ? (await res.json().catch(() => null))?.error : null;
    return { ok: false, error: typeof msg === "string" ? msg : "This can't be undone any more. Reload the page." };
  }

  async function saveStaff(member: Staff) {
    const prev = savedRows.current.get(member.id) ?? staff.find((p) => p.id === member.id);
    setSaving(true);
    try {
      const held = prev ?? member;
      const result = await putStaff(member, held.eligibleShiftTypeIds, rulesPatch(member, held), held);
      if (!result) {
        if (prev) setStaff((cur) => cur.map((p) => p.id === member.id ? prev : p));
        return;
      }
      const saved = result.row;
      setEditingId(null);
      remember(saved);
      setStaff((cur) => cur.map((p) => p.id === saved.id ? saved : p));
      markSaved({ kind: "saved", id: member.id, isActive: member.isActive });
      if (prev?.isActive && !member.isActive) detachLocal(member.id);
      if (prev) {
        pushUndo({
          label: `Updated ${member.initials}`,
          execute: async () => {
            // Undo this edit only: the other fields go back to `prev`; the eligibility list loses
            // exactly what this save added and regains what it removed — a shift turned on
            // elsewhere meanwhile (kept by the save) stays (Codex #385).
            // Card #206: the rule lists go back only where this save changed them (its mask),
            // based on the versions this save produced — refused if changed elsewhere since.
            const u = undoList(saved.eligibleShiftTypeIds, result.applied);
            // Card #223: if this save deactivated them and unlinked a real login, link it back
            // after the re-activating PUT; a refused re-link keeps the saved re-activation.
            const res = await undoThenRelink(
              async () => (await putStaff({ ...prev, eligibleShiftTypeIds: u.list }, u.base, undoRulesPatch(prev, saved, result.sent), saved))?.row ?? null,
              result.deactivationId,
              fetchRestore,
              (row): Staff => ({ ...row, loginUserId: null, loginStatus: "none" }), // card #231: refused ⇒ unlinked
            );
            if (!res) return; // refused: nothing changed on the server, so nothing changes here
            const back = res.row;
            remember(back);
            setStaff((cur) => cur.map((p) => p.id === back.id ? back : p));
            if (res.relinked) setLogins((cur) => relinkLoginLocal(cur, back.id, back.loginUserId));
            markSaved({ kind: "saved", id: prev.id, isActive: prev.isActive });
            if (res.error) alert(`${prev.initials} is active again, but their login could not be linked back: ${res.error}`);
          },
        });
      }
    } finally {
      setSaving(false);
    }
  }

  async function deleteStaff(id: string) {
    const member = savedRows.current.get(id) ?? staff.find((p) => p.id === id);
    if (!member) return;
    if (!confirm(`Remove ${member.initials}? If they have assignments, they'll be deactivated instead.`)) return;

    setSaving(true);
    try {
      const res = await fetch("/api/staff", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      if (!res.ok) return;
      const result = await res.json();
      detachLocal(id);
      markSaved(result.deactivated ? { kind: "deactivated", id } : { kind: "removed", id });
      if (result.deactivated) {
        remember({ ...member, isActive: false });
        setStaff((prev) => prev.map((p) => p.id === id ? { ...member, isActive: false } : p));
      } else {
        savedRows.current.forget(id);
        setStaff((prev) => prev.filter((p) => p.id !== id));
      }
      setEditingId(null);

      pushUndo({
        label: result.deactivated ? `Deactivated ${member.initials}` : `Removed ${member.initials}`,
        execute: async () => {
          if (result.deactivated && typeof result.deactivationId === "string") {
            // Card #223: re-activate and link back the real login the deactivation unlinked.
            const res = await fetchRestore(result.deactivationId);
            if (res.ok === false) alert(res.error);
            if (!res?.ok) return;
            const back = res.row;
            remember(back);
            setStaff((cur) => cur.map((p) => p.id === id ? back : p));
            setLogins((cur) => relinkLoginLocal(cur, back.id, back.loginUserId));
            markSaved({ kind: "saved", id, isActive: true });
          } else if (result.deactivated) {
            // No real login was unlinked (or a server from before card #223): re-activate only.
            const res = await putStaff({ ...member, isActive: true }, member.eligibleShiftTypeIds, rulesPatch(member, member), member);
            if (!res) return;
            const back = res.row;
            remember(back);
            setStaff((cur) => cur.map((p) => p.id === id ? back : p));
            markSaved({ kind: "saved", id, isActive: true });
          } else if (typeof result.removalId === "string") {
            // Card #220: bring back the same person (same id, rules, requests, links) from the
            // snapshot the remove kept. Refused (409) when that's no longer possible; nothing changes.
            const res = await fetchRestore(result.removalId);
            if (res.ok === false) alert(res.error);
            if (!res?.ok) return;
            const back = res.row;
            remember(back);
            setStaff((cur) => [...cur.filter((p) => p.id !== back.id), back].sort((a, b) => a.sortOrder - b.sortOrder));
            // Card #226: the page's own login list shows the login linked again.
            setLogins((cur) => relinkLoginLocal(cur, back.id, back.loginUserId));
            markSaved({ kind: "added", id: back.id, isActive: back.isActive });
          } else {
            // A server from before card #220 (no snapshot): re-create from the old row, as before.
            const res = await fetch("/api/staff", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(member),
            }).catch(() => null);
            if (!res?.ok) return;
            const created = await res.json();
            // Card #206: hold what the server created (its lists with their versions), never the
            // removed row's lists under the new row's versions. Card #220 restores the rest.
            const back = staffFromCreated(created, member.employmentTypeName);
            remember(back);
            setStaff((cur) => [...cur, back].sort((a, b) => a.sortOrder - b.sortOrder));
            markSaved({ kind: "added", id: created.id, isActive: !!created.isActive });
          }
        },
      });
    } finally {
      setSaving(false);
    }
  }

  async function addStaff() {
    setSaving(true);
    try {
      const defaultType = employmentTypes[0];
      const res = await fetch("/api/staff", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "New Staff", initials: "NEW", employmentTypeId: defaultType?.id }),
      });
      if (!res.ok) return;
      const created = await res.json();
      const newProv = staffFromCreated(created, defaultType?.name ?? "");
      remember(newProv);
      setStaff((prev) => [...prev, newProv]);
      markSaved({ kind: "added", id: created.id, isActive: !!created.isActive });
      setEditingId(created.id);

      pushUndo({
        label: "Added new staff member",
        execute: async () => {
          const res = await fetch("/api/staff", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: created.id }),
          }).catch(() => null);
          if (!res?.ok) return;
          savedRows.current.forget(created.id);
          setStaff((cur) => cur.filter((p) => p.id !== created.id));
          markSaved({ kind: "removed", id: created.id });
        },
      });
    } finally {
      setSaving(false);
    }
  }

  type SortKey = "sortOrder" | "initials" | "name" | "employmentTypeName" | "ftePercentage" | "isAutoScheduled";
  const [sortBy, setSortBy] = useState<SortKey>("sortOrder");
  const [sortAsc, setSortAsc] = useState(true);

  function toggleSort(key: SortKey) {
    if (sortBy === key) { setSortAsc(!sortAsc); }
    else { setSortBy(key); setSortAsc(true); }
  }

  function sortIndicator(key: SortKey) {
    return sortBy === key ? (sortAsc ? " ▲" : " ▼") : "";
  }

  function sorted(list: Staff[]) {
    return [...list].sort((a, b) => {
      if (sortBy === "ftePercentage") {
        if (a.isAutoScheduled !== b.isAutoScheduled) {
          return a.isAutoScheduled ? -1 : 1;
        }
      }
      const va = a[sortBy] ?? "";
      const vb = b[sortBy] ?? "";
      let cmp: number;
      if (typeof va === "boolean") {
        cmp = (va === vb ? 0 : va ? -1 : 1);
      } else if (typeof va === "string") {
        cmp = va.localeCompare(vb as string);
      } else {
        cmp = (va as number) - (vb as number);
      }
      if (cmp !== 0) return sortAsc ? cmp : -cmp;
      if (sortBy !== "initials" && sortBy !== "sortOrder") {
        return a.initials.localeCompare(b.initials);
      }
      return 0;
    });
  }

  const activeStaff = sorted(staff.filter((p) => p.isActive));
  const inactiveStaff = sorted(staff.filter((p) => !p.isActive));
  const scheduledCount = activeStaff.filter((p) => p.isAutoScheduled).length;
  const unscheduledCount = activeStaff.filter((p) => !p.isAutoScheduled).length;

  const ep = editingStaff;

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-6xl mx-auto px-6 py-8">
        <div className="flex items-center justify-between mb-6">
          <div>
            <h2 className="text-lg font-semibold text-slate-100">Staff Directory</h2>
            <p className="text-sm text-slate-400">
              {activeStaff.length} active ({scheduledCount} auto-scheduled, {unscheduledCount} manual)
              {inactiveStaff.length > 0 && `, ${inactiveStaff.length} inactive`}
            </p>
          </div>
          <div className="flex gap-2">
            {inactiveStaff.length > 0 && (
              <button
                onClick={() => setShowInactive(!showInactive)}
                className="px-3 py-1.5 text-xs bg-slate-700 hover:bg-slate-600 rounded transition-colors text-slate-300"
              >
                {showInactive ? "Hide" : "Show"} inactive ({inactiveStaff.length})
              </button>
            )}
            {canEdit && (
              <button
                onClick={addStaff}
                disabled={saving}
                className="px-3 py-1.5 text-xs bg-blue-700 hover:bg-blue-600 rounded transition-colors font-medium"
              >
                + Add Staff
              </button>
            )}
          </div>
        </div>

        <div className="bg-slate-800/50 border border-slate-700 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-slate-400 uppercase tracking-wider bg-slate-800">
                  <th className="text-left py-2.5 px-3 w-16 cursor-pointer hover:text-slate-200 transition-colors select-none" onClick={() => toggleSort("initials")}>
                    ID{sortIndicator("initials")}
                  </th>
                  <th className="text-left py-2.5 px-3 cursor-pointer hover:text-slate-200 transition-colors select-none" onClick={() => toggleSort("name")}>
                    Name{sortIndicator("name")}
                  </th>
                  <th className="text-center py-2.5 px-3 w-20 cursor-pointer hover:text-slate-200 transition-colors select-none" onClick={() => toggleSort("employmentTypeName")}>
                    Type{sortIndicator("employmentTypeName")}
                  </th>
                  <th className="text-center py-2.5 px-3 w-14 cursor-pointer hover:text-slate-200 transition-colors select-none" onClick={() => toggleSort("ftePercentage")}>
                    FTE{sortIndicator("ftePercentage")}
                  </th>
                  <th className="text-center py-2.5 px-3 w-20">Allocated</th>
                  <th className="text-center py-2.5 px-3 w-24">Unallocated</th>
                  <th className="text-left py-2.5 px-3 w-40">Split of their FTE</th>
                  <th className="text-center py-2.5 px-3 w-40">Availability</th>
                  <th className="text-center py-2.5 px-3 w-14 cursor-pointer hover:text-slate-200 transition-colors select-none" onClick={() => toggleSort("isAutoScheduled")}>
                    Auto{sortIndicator("isAutoScheduled")}
                  </th>
                  <th className="text-center py-2.5 px-3 w-36">Login</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-700/50">
                {activeStaff.map((p) => {
                  const hasAdv = p.availabilityRules.some((r) => !isPlainRule(r));
                  return (
                    <tr
                      key={p.id}
                      className={`hover:bg-slate-800/50 transition-colors ${canEdit ? "cursor-pointer" : ""}`}
                      onClick={() => canEdit && setEditingId(p.id)}
                    >
                      <td className="py-2 px-3">
                        <span className={`font-mono font-bold ${!p.isAutoScheduled ? "text-amber-400" : "text-slate-200"}`}>
                          {p.initials}
                        </span>
                      </td>
                      <td className="py-2 px-3">
                        <span className="text-sm text-slate-300">{p.name}</span>
                      </td>
                      <td className="py-2 px-3 text-center">
                        <span className={`text-xs ${p.isAutoScheduled ? "text-slate-400" : "text-amber-400"}`}>
                          {p.employmentTypeName}
                        </span>
                      </td>
                      <td className="py-2 px-3 text-center">
                        <span className="text-xs text-slate-400 font-mono">
                          {fteColumnLabel(p)}
                        </span>
                      </td>
                      <td className="py-2 px-3 text-center text-xs text-slate-400 font-mono">{fteSplit(allocatedPerson(p), allShiftTypes)?.allocated.toFixed(2) ?? "—"}</td>
                      <td className="py-2 px-3 text-center text-xs text-slate-200 font-mono">{fteSplit(allocatedPerson(p), allShiftTypes)?.unallocated.toFixed(2) ?? "—"}</td>
                      <td className="py-2 px-3"><FteSplitBar person={allocatedPerson(p)} shifts={allShiftTypes} /></td>
                      <td className="py-2 px-3">
                        <div className="flex gap-0.5 justify-center items-center">
                          {DAY_INDICES.map((d) => {
                            const active = hasBaseRule(p.availabilityRules, d);
                            const adv = hasAdvancedRule(p.availabilityRules, d);
                            return (
                              <span
                                key={d}
                                className={[
                                  "w-5 h-5 text-[10px] rounded font-medium flex items-center justify-center relative",
                                  active ? "bg-blue-600/40 text-blue-300" : "bg-slate-700/50 text-slate-600",
                                ].join(" ")}
                              >
                                {DAY_SHORT[d]}
                                {adv && (
                                  <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-amber-400" />
                                )}
                              </span>
                            );
                          })}
                          {hasAdv && <span className="text-[9px] text-amber-400 ml-1">*</span>}
                        </div>
                      </td>
                      <td className="py-2 px-3 text-center">
                        <span className={p.isAutoScheduled ? "text-emerald-400" : "text-slate-600"}>
                          {p.isAutoScheduled ? "✓" : "—"}
                        </span>
                      </td>
                      <td className="py-2 px-3 text-center">
                        <LoginStatusBadge {...loginFor(p)} staffId={p.id} staffActive={p.isActive} canEditUsers={canEditUsers} />
                      </td>
                    </tr>
                  );
                })}
                {showInactive && inactiveStaff.map((p) => (
                  <tr
                    key={p.id}
                    className={`hover:bg-slate-800/50 transition-colors opacity-50 ${canEdit ? "cursor-pointer" : ""}`}
                    onClick={() => canEdit && setEditingId(p.id)}
                  >
                    <td className="py-2 px-3"><span className="font-mono font-bold text-slate-500">{p.initials}</span></td>
                    <td className="py-2 px-3"><span className="text-sm text-slate-500">{p.name}</span></td>
                    <td className="py-2 px-3 text-center"><span className="text-xs text-slate-600">{p.employmentTypeName}</span></td>
                    <td className="py-2 px-3 text-center"><span className="text-xs text-slate-600">—</span></td>
                    <td className="py-2 px-3 text-center text-xs text-slate-600">—</td>
                    <td className="py-2 px-3 text-center text-xs text-slate-600">—</td>
                    <td className="py-2 px-3 text-xs text-slate-600">—</td>
                    <td className="py-2 px-3"><div className="flex gap-0.5 justify-center">{DAY_INDICES.map((d) => (<span key={d} className="w-5 h-5 text-[10px] rounded font-medium flex items-center justify-center bg-slate-700/30 text-slate-700">{DAY_SHORT[d]}</span>))}</div></td>
                    <td className="py-2 px-3 text-center text-slate-600">—</td>
                    <td className="py-2 px-3 text-center"><LoginStatusBadge {...loginFor(p)} staffId={p.id} staffActive={p.isActive} canEditUsers={canEditUsers} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="mt-4 px-1">
          <div className="flex items-center gap-4 text-xs text-slate-500">
            <span className="flex items-center gap-1">
              <span className="text-slate-200 font-mono font-bold">AB</span> Auto-scheduled
            </span>
            <span className="flex items-center gap-1">
              <span className="text-amber-400 font-mono font-bold">AB</span> Manual only
            </span>
            <span className="text-slate-600">|</span>
            <span className="flex items-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400 inline-block" /> Advanced rules
            </span>
            {canEdit && <>
              <span className="text-slate-600">|</span>
              <span>Click row to edit</span>
            </>}
          </div>
        </div>
      </div>

      {ep && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => cancelEdit()}>
          <div
            className="bg-slate-800 border border-slate-600 rounded-xl shadow-2xl w-full max-w-lg mx-4 max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-700">
              <div className="flex items-center gap-3">
                <span className={`font-mono font-bold text-lg ${!ep.isAutoScheduled ? "text-amber-400" : "text-slate-200"}`}>{ep.initials}</span>
                <span className="text-slate-400">{ep.name}</span>
              </div>
              <button onClick={cancelEdit} className={buttonClass("secondary", "icon")} aria-label="Close" title="Close">×</button>
            </div>

            <div className="px-6 py-4">
              <div className="text-xs uppercase tracking-wider text-slate-500 font-semibold mb-2">Identity</div>
              <FieldRow label="Initials" description="Short code shown on the schedule grid">
                <input className="w-20 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-sm font-mono text-center" value={ep.initials} onChange={(e) => updateField(ep.id, "initials", e.target.value)} />
              </FieldRow>
              <FieldRow label="Full name">
                <input className="w-56 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-sm" value={ep.name} onChange={(e) => updateField(ep.id, "name", e.target.value)} />
              </FieldRow>
              <FieldRow label="Employment type" description="Changing type applies its default scheduling values">
                <select
                  className="bg-slate-700 border border-slate-600 rounded px-2 py-1 text-sm"
                  value={ep.employmentTypeId}
                  onChange={(e) => changeEmploymentType(ep.id, e.target.value)}
                >
                  {employmentTypes.map((et) => (
                    <option key={et.id} value={et.id}>{et.name}</option>
                  ))}
                </select>
              </FieldRow>
              {typeOf(ep)?.usesFtePercentage && (
                <FieldRow label="FTE" description="Target hours = FTE x pay period hours">
                  <DecimalField
                    aria-label="FTE"
                    required
                    min={0}
                    max={9.999}
                    decimals={3}
                    className="w-20 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-sm font-mono"
                    value={ep.ftePercentage}
                    onValueChange={(v) => { if (v != null) updateField(ep.id, "ftePercentage", v); }}
                  />
                </FieldRow>
              )}
              <AllocatedTime
                key={ep.id}
                person={allocatedPerson(ep)}
                typeName={ep.employmentTypeName}
                rows={ep.allocations}
                onChange={(rows) => updateField(ep.id, "allocations", rows)}
                shifts={allShiftTypes}
                roster={staff.filter((p) => p.isActive && p.isAutoScheduled).map(allocatedPerson)}
                canSeeWorked={canSeeWorked}
              />
              {typeOf(ep)?.allowsFixedHours && (
                <FieldRow label="Fixed hours per pay period" description="Unchecked: no hours target, no PP colors or hours alerts">
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      aria-label="Fixed hours per pay period"
                      checked={ep.fixedHoursPerPp != null}
                      onChange={(e) => updateField(ep.id, "fixedHoursPerPp", e.target.checked ? 0 : null)}
                      className="rounded border-slate-600 w-4 h-4"
                    />
                    {ep.fixedHoursPerPp != null && (
                      <>
                        {/* 0 = ticked but not filled in yet (shown blank, flagged below). */}
                        <DecimalField
                          aria-label="Hours per pay period"
                          min={0}
                          max={999}
                          decimals={2}
                          className={`w-24 bg-slate-700 border rounded px-2 py-1 text-sm font-mono ${isValidFixedHours(ep.fixedHoursPerPp) ? "border-slate-600" : "border-red-500"}`}
                          value={ep.fixedHoursPerPp === 0 ? null : ep.fixedHoursPerPp}
                          placeholder="hours"
                          onValueChange={(v) => updateField(ep.id, "fixedHoursPerPp", v ?? 0)}
                        />
                        <span className="text-xs text-slate-500">hrs</span>
                        {!isValidFixedHours(ep.fixedHoursPerPp) && (
                          <span className="text-xs text-red-400">Enter hours above 0 (max 999)</span>
                        )}
                      </>
                    )}
                  </div>
                </FieldRow>
              )}
              <FieldRow label="Active" description="Inactive staff are hidden from the schedule">
                <input type="checkbox" checked={ep.isActive} onChange={(e) => updateField(ep.id, "isActive", e.target.checked)} className="rounded border-slate-600 w-4 h-4" />
              </FieldRow>
              <FieldRow label="Auto-schedule" description="Include this person in the auto-scheduler">
                <input type="checkbox" checked={ep.isAutoScheduled} onChange={(e) => updateField(ep.id, "isAutoScheduled", e.target.checked)} className="rounded border-slate-600 w-4 h-4" />
              </FieldRow>
              {canEditUsers && (
                <LoginLinkRow
                  staffId={ep.id}
                  staffActive={canLinkLogin(savedActive, ep.id, ep.isActive)}
                  logins={logins}
                  onChange={setLogins}
                />
              )}
            </div>

            <div className="px-6 py-4 border-t border-slate-700">
              <div className="text-xs uppercase tracking-wider text-slate-500 font-semibold mb-2">Scheduling</div>
              <EligibleShiftsSection ep={ep} allShiftTypes={allShiftTypes} updateField={updateField} />
              <ShiftHoursOverrideSection ep={ep} allShiftTypes={allShiftTypes} updateField={updateField} />
              <div className="py-2.5">
                <div className="text-sm text-slate-200 mb-2">Availability</div>
                <AvailabilityEditor
                  rules={ep.availabilityRules}
                  onChange={(rules) => updateField(ep.id, "availabilityRules", rules)}
                  allStaff={staff.filter((p) => p.isActive).map((p) => ({ id: p.id, initials: p.initials }))}
                  currentStaffId={ep.id}
                />
              </div>
              <div className="py-2.5">
                <div className="text-sm text-slate-200 mb-2">Standing commitments</div>
                <StandingCommitmentsEditor
                  commitments={ep.standingCommitments}
                  allShiftTypes={allShiftTypes}
                  onChange={(next) => updateField(ep.id, "standingCommitments", next)}
                />
              </div>
            </div>

            <div className="flex items-center justify-between px-6 py-4 border-t border-slate-700">
              {canEdit && (
                <button
                  onClick={() => deleteStaff(ep.id)}
                  className="px-3 py-1.5 text-xs bg-red-900/50 hover:bg-red-800/50 text-red-400 border border-red-800/50 rounded transition-colors"
                >
                  Delete
                </button>
              )}
              <div className="flex gap-2">
                <button
                  onClick={cancelEdit}
                  className="px-4 py-1.5 text-sm bg-slate-700 hover:bg-slate-600 rounded transition-colors"
                >
                  {canEdit ? "Cancel" : "Close"}
                </button>
                {canEdit && (
                  <button
                    onClick={() => saveStaff(ep)}
                    disabled={saving || !fixedHoursOk(ep) || !allocationsOk(ep)}
                    className="px-4 py-1.5 text-sm bg-emerald-700 hover:bg-emerald-600 rounded transition-colors font-medium"
                  >
                    {saving ? "Saving..." : "Save"}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {undo && <UndoToast action={undo} onUndo={executeUndo} onDismiss={dismissUndo} />}
    </div>
  );
}
