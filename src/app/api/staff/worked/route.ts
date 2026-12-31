// Card #1327: GET ?id=<staffId> → the days this person worked in the last 12 months, by work shift. Read by the staff
// editor's "Show what they actually worked"; it needs both permissions, because it is schedule history.
import { getSession } from "@/lib/auth-guard";
import { prisma } from "@/lib/prisma";
import { gated } from "@/lib/write-gate";
import { readTuning } from "@/lib/scheduler-tuning";
import { workedShare } from "@/lib/worked-share";
import { resolveZone, wallClock } from "@/lib/time-zone";
import { NextRequest, NextResponse } from "next/server";

async function handleGET(req: NextRequest) {
  const { error, permissions } = await getSession("staff:view");
  if (error) return error;
  if (!permissions.includes("schedule:view")) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const id = req.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Missing id" }, { status: 400 });
  // Whole days up to yesterday in the schedule's own time zone, so a shift of today or later is never counted as worked.
  const prefs = await prisma.schedulingPreferences.findFirst();
  const now = wallClock(new Date(), resolveZone(prefs?.timeZone));
  const today = new Date(Date.UTC(now.year, now.month - 1, now.day));
  const from = new Date(today);
  from.setUTCFullYear(from.getUTCFullYear() - 1);
  const range = { gte: from, lt: today };
  const [person, assignments, shifts, overrides, holidays] = await Promise.all([
    prisma.staff.findUnique({ where: { id }, select: { id: true } }),
    prisma.assignment.findMany({ where: { staffId: id, date: range }, select: { date: true, shiftTypeId: true } }),
    prisma.shiftType.findMany({ select: { id: true, category: true, isLeave: true, isOffShift: true, defaultHours: true, defaultHoursWeekend: true, defaultHoursHoliday: true } }),
    prisma.staffShiftOverride.findMany({ where: { staffId: id } }),
    prisma.holiday.findMany({ where: { date: range }, select: { date: true } }),
  ]);
  if (!person) return NextResponse.json({ error: "Staff member not found" }, { status: 404 });
  const day = (d: Date) => d.toISOString().slice(0, 10);
  return NextResponse.json(workedShare({
    staffId: id, shifts, overrides,
    assignments: assignments.map((a) => ({ date: day(a.date), shiftTypeId: a.shiftTypeId })),
    holidays: new Set(holidays.map((h) => day(h.date))),
    weekendStartDow: readTuning(prefs).weekendStartDow,
  }));
}

export const GET = gated(handleGET);
