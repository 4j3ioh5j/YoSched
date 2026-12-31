import { parseAutoVersionMode } from "@/lib/auto-version";
import { readTuning } from "@/lib/scheduler-tuning";
import { prisma } from "@/lib/prisma";
import { getPayPeriods } from "@/lib/pay-periods-server";
import { computeFairness } from "@/lib/fairness";
import { allocatedPart, distributionWeight, usesUnallocated } from "@/lib/allocation";
import { deriveEquityFactorCodes } from "@/lib/equity-factors";
import { ScheduleGrid } from "./schedule-grid";
import { NavHeader } from "./nav-header";
import { EditorPresenceBanner } from "./editor-presence-banner";
import { getPageSession } from "@/lib/auth-guard";
import { resolveUpdaterNames } from "@/lib/assignment-attribution";
import { isRequestVisibleToViewer } from "@/lib/schedule-requests";
import { printRuleProps, aggregateColumnProps, orderedStaffRows } from "@/lib/schedule-props";
import { parseLiveScope } from "@/lib/live-scope";
import { parseSpecialColumnOrder } from "@/lib/special-columns";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { MarketingLanding } from "./marketing-landing";
import { pageMetadata } from "@/lib/site-metadata";
import type { Metadata } from "next";
import { effectiveFte, effectiveFixedHours } from "@/lib/fte";
import { dayShadingFrom } from "@/lib/day-shading";
import { printLayoutFrom } from "@/lib/print-layout";
import { buildHolidayGroups } from "@/lib/holiday-rules";
import { loadHolidayRules } from "@/lib/holiday-rules-db";
import { parseMonthParam } from "@/lib/approval-bar";

// This route is reachable at two live addresses (apex proxy + tunnel alias), so it has to
// say which one is real. og:url is not a canonical signal to Google — only <link rel=canonical> is.
// Card #753 slice G: the canonical comes from the server's public address, per request.
export function generateMetadata(): Metadata {
  return pageMetadata("/");
}

export const dynamic = "force-dynamic";

export default async function Home({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  // Logged-out visitors (and web-filter categorization crawlers) get the public
  // marketing landing instead of a bounce to /login — that public content is
  // what lets corporate filters categorize the domain as legitimate business
  // software. Signed-in users fall through to the schedule grid below.
  const session = await auth();
  if (!session?.user) return <MarketingLanding />;
  // Card #841: the month in the page address (?month=YYYY-MM), so a reload opens on it.
  const initialMonth = parseMonthParam((await searchParams).month);

  const { error, permissions, staffId } = await getPageSession("schedule:view");
  if (error) redirect("/login");
  const canEdit = permissions!.includes("schedule:edit");
  // Viewing OTHER staff's requests requires requests:view. Users without it (e.g.
  // Staff) only ever see their OWN pending request chrome on the grid; everyone
  // else's pending asks are withheld server-side so they never reach the client.
  // Approved requests are honored as real shifts (the published schedule) and stay
  // visible to all — they're not "viewing a request" any more than seeing a shift.
  const canViewAllRequests = permissions!.includes("requests:view");
  // Live what-if mode fetches the engine input bundle, which requires schedule:auto
  // AND requests:view (it serves raw request/availability data) — gate the button
  // on the real permission so it never shows a 403-only control.
  const canLive = permissions!.includes("schedule:auto") && canViewAllRequests;
  // Clear Auto removes auto-scheduled cells — a pure schedule:auto operation (DELETE
  // /api/auto-schedule requires only schedule:auto, no requests:view). Gate it on
  // schedule:auto directly so it matches the server and never shows a 403-only
  // control (an edit-only user must NOT see it; an auto-only user MUST).
  const canAuto = permissions!.includes("schedule:auto");
  // The Help modal's "Full user manual" link — gated on the separate manual:view
  // permission (default-granted to level-1+ groups), and the /manual route it opens
  // re-checks the same permission server-side.
  const canViewManual = permissions!.includes("manual:view");
  const [staff, shiftTypes, assignments, payPeriods, holidays, staffOverrides, desirabilityWeights, staffingReqs, schedPrefs, equityFactors, followRules, countColumns, printColumnRules, printAggregateColumns, currentVersions, scheduleRequests, mutedAlerts, requiredFollowers] =
    await Promise.all([
      prisma.staff.findMany({
        // Active roster + any inactive staff that has assignments, so the grid
        // can show historical staff as columns on the months they worked.
        // computeFairness still gates on isActive && isAutoScheduled, so this does
        // not change the schedule's fairness badges. Column order is applied below
        // by orderStaff(); sortOrder only feeds its "manual" criterion.
        where: { OR: [{ isActive: true }, { assignments: { some: {} } }] },
        orderBy: { sortOrder: "asc" },
        include: { availabilityRules: true, eligibleShifts: true, employmentType: true, allocations: true },
      }),
      prisma.shiftType.findMany({ orderBy: { sortOrder: "asc" } }),
      prisma.assignment.findMany(),
      getPayPeriods(),
      prisma.holiday.findMany({ orderBy: { date: "asc" } }),
      prisma.staffShiftOverride.findMany(),
      prisma.desirabilityWeight.findMany(),
      prisma.staffingRequirement.findMany({ orderBy: [{ shiftTypeId: "asc" }, { dayKey: "asc" }] }),
      prisma.schedulingPreferences.findFirst(),
      prisma.equityFactor.findMany({ orderBy: { sortOrder: "asc" } }),
      prisma.shiftFollowRule.findMany(),
      prisma.countColumn.findMany({ orderBy: { sortOrder: "asc" } }),
      prisma.printColumnRule.findMany({ orderBy: { sortOrder: "asc" } }),
      prisma.printAggregateColumn.findMany({ orderBy: { sortOrder: "asc" } }),
      // Current saved version per month (metadata only) so the grid footer can
      // show the version number and detect live drift via snapshotHash.
      prisma.scheduleVersion.findMany({
        where: { isCurrent: true },
        select: { year: true, month: true, versionNumber: true, comment: true, snapshotHash: true, createdAt: true },
      }),
      // Schedule requests — the grid filters to the visible month client-side and
      // renders approved (live) vs pending (proposed) differently.
      prisma.scheduleRequest.findMany({ orderBy: { receivedAt: "desc" } }),
      // Muted alerts — shared across logins. Keys seed the grid's mute state so
      // silenced alerts stay out of the counts for everyone.
      prisma.mutedAlert.findMany({ select: { alertKey: true } }),
      prisma.requiredFollower.findMany({ select: { sourceShiftId: true, followerShiftId: true, scope: true } }), // card #1303
    ]);
  // Card #210: holiday-rule groups for the grid's "rule pairs these days" warning.
  const holidayRuleGroups = buildHolidayGroups(
    holidays.map((h) => ({ date: h.date.toISOString().split("T")[0], holidayTypeId: h.holidayTypeId })),
    await loadHolidayRules(prisma),
  );

  // Approver names for request tooltips — schedulers (schedule:edit) only, NAME
  // only, and only the approvers actually referenced. Plain viewers get null.
  const approverNames = canEdit
    ? await resolveUpdaterNames(scheduleRequests.map((r) => r.approvedBy))
    : new Map<string, string>();
  // Editor names for assignment tooltips ("changed by X") — same schedule:edit
  // gating, NAME only, only the editors actually referenced.
  const updaterNames = canEdit
    ? await resolveUpdaterNames(assignments.map((a) => a.updatedBy))
    : new Map<string, string>();

  // Left-to-right column order for the grid AND print (both consume this one
  // array; printVisibleStaffIds only filters it). Admin-configurable in Settings
  // → Staff column ordering; default = employment type → FTE% desc → alphabetical.
  // Card #71: order by the resolved FTE % (none for a type without an FTE %), not the stored value.
  const orderedStaff = orderedStaffRows(staff, schedPrefs?.staffColumnOrder);

  // ONE shift snapshot for the whole page: the assignments' shift fields and the equity
  // factors' codes are both derived from the shiftTypes list loaded above, never from a
  // per-row join — so a shift renamed between two queries cannot show two codes at once.
  const shiftById = new Map(shiftTypes.map((st) => [st.id, st] as const));
  // Card #1327: as in the auto-scheduler, by unallocated FTE as soon as one shift is distributed by it.
  const fairnessBasis = usesUnallocated(shiftTypes) ? "unallocated" : "total";
  const fairness = computeFairness({
    assignments: assignments.flatMap((a) => {
      const st = shiftById.get(a.shiftTypeId);
      if (!st) return []; // not reachable (FK); never invent a shift
      return [{
        staffId: a.staffId,
        date: a.date.toISOString().split("T")[0],
        shiftType: {
          id: st.id,
          code: st.code,
          defaultHours: st.defaultHours,
          countsTowardFte: st.countsTowardFte,
          countsAsHolidayWork: st.countsAsHolidayWork,
          isLeave: st.isLeave,
          isOffShift: st.isOffShift,
        },
      }];
    }),
    staff: staff.map((p) => ({
      id: p.id,
      initials: p.initials,
      ftePercentage: effectiveFte(p, p.employmentType) ?? 0,
      isActive: p.isActive,
      isAutoScheduled: p.isAutoScheduled,
      inFairness: p.employmentType.includedInFairness,
      eligibleShiftTypeIds: p.eligibleShifts.map((es) => es.shiftTypeId),
      weight: distributionWeight(fairnessBasis, effectiveFte(p, p.employmentType) ?? 0, allocatedPart(p.allocations, effectiveFte(p, p.employmentType), shiftTypes)),
    })),
    desirabilityWeights: desirabilityWeights.map((dw) => ({
      shiftTypeId: dw.shiftTypeId,
      dayOfWeek: dw.dayOfWeek,
      weight: dw.weight,
    })),
    holidays,
    // Linked by shift id; the code the fairness math keys on is the shift's CURRENT one.
    equityFactors: deriveEquityFactorCodes(equityFactors, shiftTypes),
  });

  const fairnessData: Record<string, { metrics: (typeof fairness.metrics)[0]; deviation: { desirability: number; holidayWork: number; overall: number }; displayDeviation: { desirability: number; holidayWork: number; overall: number } }> = {};
  for (const m of fairness.metrics) {
    const dev = fairness.deviations.get(m.staffId);
    const disp = fairness.displayDeviations.get(m.staffId);
    if (dev && disp) {
      fairnessData[m.staffId] = { metrics: m, deviation: dev, displayDeviation: disp };
    }
  }

  const shiftColorMap: Record<string, string> = {};
  for (const st of shiftTypes) {
    shiftColorMap[st.id] = st.color ?? "#6b7280";
  }

  const shiftCodeMap: Record<string, string> = {};
  for (const st of shiftTypes) {
    shiftCodeMap[st.id] = st.code;
  }

  return (
    <main className="flex flex-col h-dvh">
      <NavHeader />
      <EditorPresenceBanner />

      <ScheduleGrid
        initialMonth={initialMonth}
        canEdit={canEdit}
        canLive={canLive}
        canAuto={canAuto}
        canViewManual={canViewManual}
        staff={orderedStaff.map((p) => ({
          id: p.id,
          initials: p.initials,
          name: p.name,
          // Card #71: null when the type has no FTE %; fixed hours only when the type allows them.
          ftePercentage: effectiveFte(p, p.employmentType),
          fixedHoursPerPp: effectiveFixedHours(p, p.employmentType),
          employmentTypeId: p.employmentTypeId,
          employmentTypeName: p.employmentType.name,
          availabilityRules: p.availabilityRules.map((ar) => ({
            type: ar.type,
            strength: ar.strength,
            conditionStaffId: ar.conditionStaffId,
            whenKind: ar.whenKind,
            whenDays: ar.whenDays,
            whenPpWeek: ar.whenPpWeek,
            whenOrds: ar.whenOrds,
            whenCycleUnit: ar.whenCycleUnit,
            whenCycleN: ar.whenCycleN,
            whenCycleOffset: ar.whenCycleOffset,
          })),
          isAutoScheduled: p.isAutoScheduled,
          isActive: p.isActive,
        }))}
        assignments={assignments.map((a) => ({
          id: a.id,
          staffId: a.staffId,
          date: a.date.toISOString().split("T")[0],
          shiftTypeId: a.shiftTypeId,
          isLocked: a.isLocked,
          code: shiftCodeMap[a.shiftTypeId] ?? "?",
          color: shiftColorMap[a.shiftTypeId] ?? "#6b7280",
          source: a.source,
          autoMonth: a.autoMonth,
          autoShiftTypeId: a.autoShiftTypeId,
          updatedByName: canEdit && a.updatedBy ? updaterNames.get(a.updatedBy) ?? "Unknown" : null,
          updatedAt: a.updatedAt.toISOString(),
        }))}
        shiftTypes={shiftTypes.map((st) => ({
          id: st.id,
          code: st.code,
          name: st.name,
          color: st.color ?? "#6b7280",
          printBackgroundColor: st.printBackgroundColor ?? null,
          category: st.category,
          isLeave: st.isLeave,
          isOffShift: st.isOffShift,
          ignoresWorkingDays: st.ignoresWorkingDays,
          defaultHours: st.defaultHours,
          defaultHoursWeekend: st.defaultHoursWeekend,
          defaultHoursHoliday: st.defaultHoursHoliday,
          countsTowardFte: st.countsTowardFte,
          hotkey: st.hotkey,
          dedicatedColumn: st.dedicatedColumn,
          boldOnSchedule: st.boldOnSchedule,
          weekendPaired: st.weekendPaired,
          ownRequestsOverNext: st.ownRequestsOverNext, // card #1303
        }))}
        payPeriods={payPeriods.map((pp) => ({
          startDate: pp.startDate.toISOString().split("T")[0],
          endDate: pp.endDate.toISOString().split("T")[0],
          targetHours: pp.targetHours,
        }))}
        holidays={holidays.map((h) => ({
          date: h.date.toISOString().split("T")[0],
          name: h.name,
        }))}
        holidayRuleGroups={holidayRuleGroups}
        staffOverrides={staffOverrides.map((o) => ({
          staffId: o.staffId,
          shiftTypeId: o.shiftTypeId,
          durationHrs: o.durationHrs,
          durationHrsWeekday: o.durationHrsWeekday,
          durationHrsWeekend: o.durationHrsWeekend,
          durationHrsHoliday: o.durationHrsHoliday,
        }))}
        // Card #208: the hidden staffing minimums no longer warn. An empty list (not the
        // rows) keeps a tab still running the old grid bundle working, with no warnings.
        staffingMins={[]}
        staffingReqs={staffingReqs.map((sr) => ({
          shiftTypeId: sr.shiftTypeId,
          dayKey: sr.dayKey,
          minCount: sr.minCount,
          maxCount: sr.maxCount,
        }))}
        fairnessData={fairnessData}
        fairnessAverages={fairness.averages}
        equityShiftCodes={fairness.equityShiftCodes}
        followRules={followRules.map((r) => ({
          sourceShiftId: r.sourceShiftId,
          allowedShiftId: r.allowedShiftId,
          allowOffShifts: r.allowOffShifts,
          mode: r.mode,
        }))}
        requiredFollowers={requiredFollowers}
        countColumns={countColumns.map((c) => ({
          id: c.id,
          label: c.label,
          shiftTypeIds: c.shiftTypeIds,
        }))}
        printColumnRules={printRuleProps(printColumnRules)}
        specialColumnOrder={parseSpecialColumnOrder(schedPrefs?.specialColumnOrder)}
        printAggregateColumns={aggregateColumnProps(printAggregateColumns)}
        dateFormat={schedPrefs?.dateFormat ?? "MMMM D, YYYY"}
        defaultLiveScope={parseLiveScope(schedPrefs?.defaultLiveScope)}
        dayShading={dayShadingFrom(schedPrefs)}
        printLayout={printLayoutFrom(schedPrefs)}
        exportFileName={schedPrefs?.exportFileName ?? null}
        exportFileNameMonth={schedPrefs?.exportFileNameMonth ?? null}
        exportFileNameRange={schedPrefs?.exportFileNameRange ?? null}
        autoVersionMode={parseAutoVersionMode(schedPrefs?.autoVersionMode)}
        weekendStartDow={readTuning(schedPrefs).weekendStartDow}
        currentVersions={currentVersions.map((v) => ({
          year: v.year,
          month: v.month,
          versionNumber: v.versionNumber,
          comment: v.comment,
          snapshotHash: v.snapshotHash,
          savedAt: v.createdAt.toISOString(),
        }))}
        scheduleRequests={scheduleRequests
          .filter((r) => isRequestVisibleToViewer(r, { canViewAll: canViewAllRequests, viewerStaffId: staffId }))
          .map((r) => ({
          id: r.id,
          staffId: r.staffId,
          startDate: r.startDate.toISOString().split("T")[0],
          endDate: r.endDate.toISOString().split("T")[0],
          kind: r.kind as "OFF" | "LEAVE" | "NEGATE_SHIFT" | "REQUEST_SHIFT",
          shiftTypeIds: r.shiftTypeIds,
          leaveShiftTypeId: r.leaveShiftTypeId,
          strength: r.strength as "hard" | "soft",
          status: r.status as "pending" | "approved" | "declined" | "withdrawn" | "fulfilled",
          autoApproved: r.autoApproved,
          receivedAt: r.receivedAt.toISOString(),
          approvedAt: r.approvedAt ? r.approvedAt.toISOString() : null,
          approvedByName: canEdit && r.approvedBy ? approverNames.get(r.approvedBy) ?? "Unknown" : null,
          flaggedReason: r.flaggedReason,
          source: r.source,
          notes: r.notes,
          offStrategyOrder: r.offStrategyOrder,
        }))}
        mutedAlertKeys={mutedAlerts.map((m) => m.alertKey)}
      />
    </main>
  );
}
