import { NextRequest, NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { readMergeUpload, bad } from "@/lib/merge-form";
import { readScheduleFile } from "@/lib/merge-file-read";
import { fileMonths, filePeople } from "@/lib/merge-file-match";
import { staffWithAliases } from "@/lib/merge-context";
import { matchSettingsFrom, readLimitsFrom } from "@/lib/merge-settings";
import { monthsAround, spanOf, spanRange, ymKey, type Ym } from "@/lib/merge-months";
import { printLayoutFrom } from "@/lib/print-layout";
import { resolveZone, wallClock } from "@/lib/time-zone";
import { identifyUpload } from "@/lib/merge-identify";

// Card #993 P1: which months an uploaded file holds, so the merge dialog can pick them before
// anything is compared. The upload rules are the review's (src/lib/merge-form.ts: login and "who
// may merge" before the upload is read, the size caps); each sheet's month is read as the review
// reads it. Read only: nothing is written. Card #993 P2: it also says which file YoSched already
// knows the upload to be (`identity`, src/lib/merge-file-name.ts), so the dialog never asks for a name.
// Card #1018 L1: and what the Import file box says of it: `sheets`, `dates` (the whole months found, or
// null) and `people` (filePeople: the people its dated sheets have a column for).

const pad = (n: number) => String(n).padStart(2, "0");

async function handlePOST(req: NextRequest) {
  const u = await readMergeUpload(req);
  if (!u.ok) return u.response;
  const read = await readScheduleFile(u.value.fileName, u.value.bytes, readLimitsFrom(u.value.settings));
  if (!read.ok) return bad(read.error);
  const identity = await identifyUpload(u.value.fileName, u.value.bytes, u.value.settings.fileNamePattern, read.kind === "xlsx" ? read.stamp : null);
  const [prefs, staff, aliases] = await Promise.all([
    prisma.schedulingPreferences.findFirst(),
    prisma.staff.findMany({ select: { id: true, initials: true, name: true } }),
    prisma.mergeStaffAlias.findMany({ select: { staffId: true, alias: true } }),
  ]);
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
  const sorted = [...months.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v);
  const dates = sorted.length > 0 ? spanRange({ from: sorted[0], to: sorted[sorted.length - 1] }) : null;
  const people = filePeople(read.sheets, settings, staffWithAliases(staff, aliases));
  return NextResponse.json({ months: sorted, unknownSheets, identity, sheets: read.sheets.length, dates, people });
}

export const POST = gated(handlePOST);
