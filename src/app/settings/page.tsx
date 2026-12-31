import { parseAutoVersionMode } from "@/lib/auto-version";
import { parseArchiveDays, parseArchiveLeaveRule } from "@/lib/request-lines";
import { readTuning } from "@/lib/scheduler-tuning";
import { parseSpecialColumnOrder } from "@/lib/special-columns";
import { prisma } from "@/lib/prisma";
import { loadHolidayRules, holidayRulesVersion } from "@/lib/holiday-rules-db";
import { deriveEquityFactorCodes } from "@/lib/equity-factors";
import { getPayPeriods } from "@/lib/pay-periods-server";
import { SettingsPage } from "./settings-page";
import { NavHeader } from "../nav-header";
import { getPageSession } from "@/lib/auth-guard";
import { parsePendingRequestMode, parseRequestConflictPolicy, parseApprovalConflictPolicy, parseOffStrategyOrder, DEFAULT_OFF_STRATEGY_ORDER } from "@/lib/schedule-requests";
import { coerceConditions } from "@/lib/print-column-visibility";
import { liveCriteria } from "@/lib/print-criteria";
import { parseLiveScope } from "@/lib/live-scope";
import { parseShiftShareBasis } from "@/lib/shift-share";
import { parseHolidayPolicy, DEFAULT_HOLIDAY_USUAL_WEEKDAY_PCT } from "@/lib/holiday-policy";
import { dayShadingFrom } from "@/lib/day-shading";
import { printLayoutFrom } from "@/lib/print-layout";
import { parseLeavePolicy } from "@/lib/leave-policy";
import { parseStaffOrderCriteria } from "@/lib/staff-order";
import { parseHoursPolicy } from "@/lib/autogen-hours-policy";
import { parseActivationWorked, parseActivationNever, parseActivationNewHire } from "@/lib/shift-activation";
import { effectiveFte } from "@/lib/fte";
import { aboutInfo } from "@/lib/about";
import { schedRedirect } from "@/lib/sched-redirect";

export const dynamic = "force-dynamic";

export default async function Settings() {
  const { error, permissions, isServerAdmin } = await getPageSession("settings:view");
  if (error) return schedRedirect("/");
  const canEditSettings = permissions!.includes("settings:edit");
  const canEditAutoGenPriority = permissions!.includes("settings:autogen-priority");
  const [shiftTypes, staffingReqs, payPeriods, holidays, desirabilityWeights, schedulingPrefsRow, departmentTargets, employmentTypes, equityFactors, followRules, followAvoids, requiredFollowers, countColumns, printColumnRules, printAggregateColumns, autoGenFactors, autoGenProfiles, staffRows] = await Promise.all([
    prisma.shiftType.findMany({ orderBy: { sortOrder: "asc" } }),
    prisma.staffingRequirement.findMany({ orderBy: [{ shiftTypeId: "asc" }, { dayKey: "asc" }] }),
    getPayPeriods(),
    prisma.holiday.findMany({ orderBy: { date: "asc" } }),
    prisma.desirabilityWeight.findMany(),
    prisma.schedulingPreferences.findFirst(),
    prisma.departmentShiftTarget.findMany({ orderBy: { shiftType: { sortOrder: "asc" } } }),
    prisma.employmentType.findMany({
      orderBy: { sortOrder: "asc" },
      include: { _count: { select: { staff: true } }, defaultEligibleShifts: true, defaultAvailability: true },
    }),
    prisma.equityFactor.findMany({ orderBy: { sortOrder: "asc" } }),
    prisma.shiftFollowRule.findMany(),
    prisma.shiftFollowAvoid.findMany(),
    prisma.requiredFollower.findMany(),
    prisma.countColumn.findMany({ orderBy: { sortOrder: "asc" } }),
    prisma.printColumnRule.findMany({ orderBy: { sortOrder: "asc" } }),
    prisma.printAggregateColumn.findMany({ orderBy: { sortOrder: "asc" } }),
    prisma.autoGenFactor.findMany({ orderBy: { sortOrder: "asc" } }),
    prisma.autoGenPriorityProfile.findMany({ orderBy: { createdAt: "desc" } }),
    // Active roster for the Staff column ordering section (live preview + manual mode).
    prisma.staff.findMany({
      where: { isActive: true },
      orderBy: { sortOrder: "asc" },
      include: { employmentType: { select: { sortOrder: true, name: true, usesFtePercentage: true, allowsFixedHours: true, includedInFairness: true, defaultFtePercentage: true } } },
    }),
  ]);
  // Card #309: everyone a printed-column People rule may name, inactive staff included.
  const printPeople = await prisma.staff.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, isActive: true } });
  // Card #210: holiday types and holiday rules (settings data).
  const [holidayTypes, holidayRuleList] = await Promise.all([
    prisma.holidayType.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
    loadHolidayRules(prisma),
  ]);

  // Lenient read of the dept-default day-off order: drop tokens for since-deleted
  // leave shifts. Seed the canonical default only when no prefs row exists yet (an
  // existing row's explicit empty order is respected — "no preference").
  const leaveShiftIds = new Set(shiftTypes.filter((s) => s.isLeave && !s.isOffShift).map((s) => s.id));
  const schedulingPrefs = {
    prefer3DayWeekends: schedulingPrefsRow?.prefer3DayWeekends ?? true,
    prefer4DayWeekends: schedulingPrefsRow?.prefer4DayWeekends ?? true,
    preferSequentialOff: schedulingPrefsRow?.preferSequentialOff ?? true,
    dateFormat: schedulingPrefsRow?.dateFormat ?? "MMMM D, YYYY",
    maxLeavePerDay: schedulingPrefsRow?.maxLeavePerDay ?? 0,
    pendingRequestMode: parsePendingRequestMode(schedulingPrefsRow?.pendingRequestMode),
    requestConflictPolicy: parseRequestConflictPolicy(schedulingPrefsRow?.requestConflictPolicy),
    approvalConflictPolicy: parseApprovalConflictPolicy(schedulingPrefsRow?.approvalConflictPolicy),
    requestArchiveDays: parseArchiveDays(schedulingPrefsRow?.requestArchiveDays),
    archiveLeaveMetBy: parseArchiveLeaveRule(schedulingPrefsRow?.archiveLeaveMetBy),
    defaultOffStrategyOrder: schedulingPrefsRow
      ? parseOffStrategyOrder(schedulingPrefsRow.defaultOffStrategyOrder, leaveShiftIds)
      : [...DEFAULT_OFF_STRATEGY_ORDER],
    defaultLiveScope: parseLiveScope(schedulingPrefsRow?.defaultLiveScope),
    requestsBeatWeekdays: schedulingPrefsRow?.requestsBeatWeekdays ?? false, // card #1261
    shiftShareBasis: parseShiftShareBasis(schedulingPrefsRow?.shiftShareBasis),
    holidayPolicy: parseHolidayPolicy(schedulingPrefsRow?.holidayPolicy),
    holidayUsualWeekdayPct: schedulingPrefsRow?.holidayUsualWeekdayPct ?? DEFAULT_HOLIDAY_USUAL_WEEKDAY_PCT, // card #349
    holidayShiftId: schedulingPrefsRow?.holidayShiftId ?? null,
    ...dayShadingFrom(schedulingPrefsRow), // card #209: explicit null stays off
    printLayout: printLayoutFrom(schedulingPrefsRow), // card #301
    exportFileName: schedulingPrefsRow?.exportFileName ?? null, // card #299
    exportFileNameMonth: schedulingPrefsRow?.exportFileNameMonth ?? null, // card #655
    exportFileNameRange: schedulingPrefsRow?.exportFileNameRange ?? null, // card #655
    autoVersionMode: parseAutoVersionMode(schedulingPrefsRow?.autoVersionMode), // card #312
    leaveHoursPolicy: parseLeavePolicy(schedulingPrefsRow?.leaveHoursPolicy),
    shiftBalanceFrom: schedulingPrefsRow?.shiftBalanceFrom?.toISOString().split("T")[0] ?? null,
    payPeriodAnchor: schedulingPrefsRow?.payPeriodAnchor?.toISOString().split("T")[0] ?? null,
    payPeriodLengthDays: schedulingPrefsRow?.payPeriodLengthDays ?? 14,
    activationWorkedDefault: parseActivationWorked(schedulingPrefsRow?.activationWorkedDefault),
    activationNeverDefault: parseActivationNever(schedulingPrefsRow?.activationNeverDefault),
    activationNewHireDefault: parseActivationNewHire(schedulingPrefsRow?.activationNewHireDefault),
    ...readTuning(schedulingPrefsRow), // card #215: scheduler tuning (lenient read)
  };

  return (
    <main className="flex flex-col h-dvh">
      <NavHeader />

      <SettingsPage
        shiftTypes={shiftTypes.map((st) => ({
          id: st.id,
          code: st.code,
          name: st.name,
          defaultHours: st.defaultHours,
          defaultHoursWeekend: st.defaultHoursWeekend,
          defaultHoursHoliday: st.defaultHoursHoliday,
          countsTowardFte: st.countsTowardFte,
          countsAsHolidayWork: st.countsAsHolidayWork,
          isLeave: st.isLeave,
          isPaid: st.isPaid,
          category: st.category,
          color: st.color ?? "#6b7280",
          printBackgroundColor: st.printBackgroundColor ?? null,
          sortOrder: st.sortOrder,
          schedulePriority: st.schedulePriority,
          isOffShift: st.isOffShift,
          isFillShift: st.isFillShift,
          weekendPaired: st.weekendPaired,
          holidayWeekendPaired: st.holidayWeekendPaired,
          spreadOverMonth: st.spreadOverMonth,
          spreadGroup: st.spreadGroup, // card #854
          evenAcrossMonths: st.evenAcrossMonths,
          shareLimit: st.shareLimit, // card #1261
          shareWithShiftId: st.shareWithShiftId,
          distributeBy: st.distributeBy, // card #1327
          shareRequestsOver: st.shareRequestsOver,
          pairedWeekendCount: st.pairedWeekendCount,
          shareAllDays: st.shareAllDays, // card #1266
          sharePreferredFirst: st.sharePreferredFirst,
          shareFewDaysFirst: st.shareFewDaysFirst,
          shareExtraRequestsTie: st.shareExtraRequestsTie,
          singleForHours: st.singleForHours,
          ownRequestsOverNext: st.ownRequestsOverNext, // card #1303
          minGapDays: st.minGapDays,
          minGapStrength: st.minGapStrength,
          ignoresWorkingDays: st.ignoresWorkingDays,
          autoSchedulable: st.autoSchedulable,
          hotkey: st.hotkey,
          dedicatedColumn: st.dedicatedColumn,
          boldOnSchedule: st.boldOnSchedule,
        }))}
        staffingReqs={staffingReqs.map((r) => ({
          id: r.id,
          shiftTypeId: r.shiftTypeId,
          dayKey: r.dayKey,
          minCount: r.minCount,
          preferredCount: r.preferredCount,
          maxCount: r.maxCount,
        }))}
        payPeriods={payPeriods.map((pp) => ({
          id: pp.id,
          startDate: pp.startDate.toISOString().split("T")[0],
          endDate: pp.endDate.toISOString().split("T")[0],
          targetHours: pp.targetHours,
        }))}
        holidays={holidays.map((h) => ({
          id: h.id,
          date: h.date.toISOString().split("T")[0],
          name: h.name,
          holidayTypeId: h.holidayTypeId,
        }))}
        holidayTypes={holidayTypes}
        holidayRules={{ version: holidayRulesVersion(holidayRuleList), rules: holidayRuleList }}
        desirabilityWeights={desirabilityWeights.map((dw) => ({
          id: dw.id,
          shiftTypeId: dw.shiftTypeId,
          dayOfWeek: dw.dayOfWeek,
          weight: dw.weight,
          reason: dw.reason,
        }))}
        schedulingPrefs={schedulingPrefs}
        departmentTargets={departmentTargets.map((d) => ({
          id: d.id,
          shiftTypeId: d.shiftTypeId,
          minCount: d.minCount,
          maxCount: d.maxCount,
          window: d.window,
          windowDays: d.windowDays,
          windowCount: d.windowCount,
          strength: d.strength,
          perFte: d.perFte,
        }))}
        employmentTypes={employmentTypes.map((et) => ({
          id: et.id,
          name: et.name,
          defaultIsAutoScheduled: et.defaultIsAutoScheduled,
          defaultFtePercentage: et.defaultFtePercentage,
          usesFtePercentage: et.usesFtePercentage,
          allowsFixedHours: et.allowsFixedHours,
          includedInFairness: et.includedInFairness,
          defaultEligibleShiftTypeIds: et.defaultEligibleShifts.map((ds) => ds.shiftTypeId),
          defaultAvailabilityRules: et.defaultAvailability.map((da) => ({
            type: da.type,
            strength: da.strength,
            whenKind: da.whenKind,
            whenDays: da.whenDays,
            whenPpWeek: da.whenPpWeek,
            whenOrds: da.whenOrds,
            whenCycleUnit: da.whenCycleUnit,
            whenCycleN: da.whenCycleN,
            whenCycleOffset: da.whenCycleOffset,
          })),
          sortOrder: et.sortOrder,
          staffCount: et._count.staff,
        }))}
        equityFactors={deriveEquityFactorCodes(equityFactors, shiftTypes).map((f) => ({
          id: f.id,
          factorType: f.factorType,
          shiftTypeId: f.shiftTypeId,
          shiftCode: f.shiftCode,
          weight: f.weight,
          enabled: f.enabled,
          sortOrder: f.sortOrder,
        }))}
        autoGenFactors={autoGenFactors.map((f) => ({
          id: f.id,
          key: f.key,
          label: f.label,
          sortOrder: f.sortOrder,
          enabled: f.enabled,
          hardness: f.hardness,
          hoursPolicy: parseHoursPolicy(f.hoursPolicy),
        }))}
        autoGenProfiles={autoGenProfiles.map((p) => ({
          id: p.id,
          name: p.name,
          order: Array.isArray(p.order) ? (p.order as string[]) : [],
          createdByName: p.createdByName,
          createdAt: p.createdAt.toISOString(),
        }))}
        shiftCodes={shiftTypes.filter((st) => !st.isOffShift && !st.isLeave).map((st) => st.code)}
        followRules={followRules.map((r) => ({
          id: r.id,
          sourceShiftId: r.sourceShiftId,
          allowedShiftId: r.allowedShiftId,
          allowOffShifts: r.allowOffShifts,
          mode: r.mode,
        }))}
        followAvoids={followAvoids.map((r) => ({ id: r.id, sourceShiftId: r.sourceShiftId, avoidShiftId: r.avoidShiftId }))}
        requiredFollowers={requiredFollowers.map((r) => ({
          id: r.id,
          sourceShiftId: r.sourceShiftId,
          followerShiftId: r.followerShiftId,
          scope: r.scope,
          countsTowardTargets: r.countsTowardTargets,
        }))}
        countColumns={countColumns.map((c) => ({
          id: c.id,
          label: c.label,
          shiftTypeIds: c.shiftTypeIds,
        }))}
        printColumnRules={printColumnRules.map((r) => ({
          id: r.id,
          label: r.label,
          enabled: r.enabled,
          mode: r.mode,
          employmentTypeIds: r.employmentTypeIds,
          minFtePercentage: r.minFtePercentage,
          maxFtePercentage: r.maxFtePercentage,
          conditions: coerceConditions(r.conditions),
        }))}
        printAggregateColumns={printAggregateColumns.map((c) => ({
          id: c.id,
          label: c.label,
          enabled: c.enabled,
          isOther: c.isOther,
          suppressMembers: c.suppressMembers,
          employmentTypeIds: c.employmentTypeIds,
          minFtePercentage: c.minFtePercentage,
          maxFtePercentage: c.maxFtePercentage,
          conditions: coerceConditions(c.conditions),
          conditionScope: c.conditionScope,
          criteria: liveCriteria(c), // card #309: null = the single rule above
        }))}
        staffColumnOrder={parseStaffOrderCriteria(schedulingPrefsRow?.staffColumnOrder)}
        specialColumnOrder={parseSpecialColumnOrder(schedulingPrefsRow?.specialColumnOrder)}
        printPeople={printPeople.map((p) => ({ id: p.id, name: p.name, isActive: p.isActive }))}
        orderableStaff={staffRows.map((p) => ({
          id: p.id,
          name: p.name,
          initials: p.initials,
          // Card #71: resolved — null when the type has no FTE % (no "· 0%" label, orders as none).
          ftePercentage: effectiveFte(p, p.employmentType),
          isAutoScheduled: p.isAutoScheduled,
          sortOrder: p.sortOrder,
          createdAt: p.createdAt.toISOString(),
          employmentType: { sortOrder: p.employmentType.sortOrder },
          employmentTypeName: p.employmentType.name,
        }))}
        canEdit={canEditSettings}
        canEditAutoGenPriority={canEditAutoGenPriority}
        canBackup={permissions!.includes("data:backup")}
        isServerAdmin={isServerAdmin === true}
        about={aboutInfo({
          version: process.env.YOSCHED_VERSION,
          commit: process.env.YOSCHED_COMMIT,
          committedAt: process.env.YOSCHED_COMMITTED_AT,
          builtAt: process.env.YOSCHED_BUILT_AT, // card #856
          makerName: process.env.YOSCHED_MAKER_NAME,
          makerUrl: process.env.YOSCHED_MAKER_URL,
        })}
      />
    </main>
  );
}
