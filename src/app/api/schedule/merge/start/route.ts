import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { getPayPeriods } from "@/lib/pay-periods-server";
import { defaultMergeRange, mayMerge, mergeSettingsFromRow } from "@/lib/merge-settings";
import { resolveZone, wallClock } from "@/lib/time-zone";

// Card #611 slice 4: what the "Merge with a file" dialog opens with. Who may merge is checked
// before anything else is read (pay periods may be regenerated, so they come after the check).

const pad = (n: number) => String(n).padStart(2, "0");
const day = (d: Date) => d.toISOString().slice(0, 10);

async function handleGET() {
  const { error, permissions } = await getSession();
  if (error) return error;
  const settings = mergeSettingsFromRow(await prisma.mergeSettings.findUnique({ where: { id: "default" } }) as Record<string, unknown> | null);
  if (!mayMerge(permissions ?? [], settings)) {
    return NextResponse.json({ error: "You don't have permission to merge the schedule with a file." }, { status: 403 });
  }
  const prefs = await prisma.schedulingPreferences.findFirst({ select: { timeZone: true } });
  const w = wallClock(new Date(), resolveZone(prefs?.timeZone ?? null));
  const today = `${w.year}-${pad(w.month)}-${pad(w.day)}`;
  const periods = (await getPayPeriods()).map((p) => ({ startDate: day(p.startDate), endDate: day(p.endDate) }));
  const files = await prisma.mergeFile.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, layoutId: true } });
  return NextResponse.json({
    today,
    range: defaultMergeRange(settings, today, periods),
    files,
    maxUploadMb: settings.maxUploadMb,
    hardRuleMode: settings.hardRuleMode,
    outputFormat: settings.outputFormat,
    // Card #993 P2: how YoSched names its merged downloads, so the dialog names a file as the server does.
    fileNamePattern: settings.fileNamePattern,
  });
}

export const GET = gated(handleGET);
