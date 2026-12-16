import { NextRequest, NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { readMergeUpload, bad } from "@/lib/merge-form";
import { readScheduleFile } from "@/lib/merge-file-read";
import { fileMonths } from "@/lib/merge-file-match";
import { matchSettingsFrom, readLimitsFrom } from "@/lib/merge-settings";
import { monthsAround, spanOf, spanRange, ymKey, type Ym } from "@/lib/merge-months";
import { printLayoutFrom } from "@/lib/print-layout";
import { resolveZone, wallClock } from "@/lib/time-zone";

// Card #993 P1: which months an uploaded file holds, so the merge dialog can pick them before
// anything is compared. The upload rules are the review's (src/lib/merge-form.ts: login and "who
// may merge" before the upload is read, the size caps); each sheet's month is read as the review
// reads it. Read only: nothing is written.

const pad = (n: number) => String(n).padStart(2, "0");

async function handlePOST(req: NextRequest) {
  const u = await readMergeUpload(req);
  if (!u.ok) return u.response;
  const read = await readScheduleFile(u.value.fileName, u.value.bytes, readLimitsFrom(u.value.settings));
  if (!read.ok) return bad(read.error);
  const prefs = await prisma.schedulingPreferences.findFirst();
  const w = wallClock(new Date(), resolveZone(prefs?.timeZone ?? null));
  const today = `${w.year}-${pad(w.month)}-${pad(w.day)}`;
  // The six chips around today: they settle a sheet name written without a year.
  const window = spanRange(spanOf(monthsAround(today)))!;
  const settings = matchSettingsFrom(u.value.settings, printLayoutFrom(prefs).dateColumnFormat);
  const found = fileMonths(read.sheets, settings, window);
  const months = new Map<string, Ym>();
  let unknownSheets = 0;
  for (const m of found) {
    if (m.year === null || m.month0 === null) { unknownSheets++; continue; }
    const ym = { year: m.year, month: m.month0 + 1 };
    months.set(ymKey(ym), ym);
  }
  return NextResponse.json({ months: [...months.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v), unknownSheets });
}

export const POST = gated(handlePOST);
