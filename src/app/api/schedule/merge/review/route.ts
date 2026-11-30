import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { readCapped } from "@/app/api/backup/http";
import { mayMerge, mergeSettingsFromRow } from "@/lib/merge-settings";
import { parseDateCols, parsePicks } from "@/lib/merge-review";
import { runReview } from "@/lib/merge-review-run";

// Card #611 slice 4: read an uploaded schedule file and compare it with YoSched. Nothing is
// written. Login and "who may merge" are checked before the upload is read; the upload is capped
// by the File merge setting while it streams, and every other field has its own small cap.

const MB = 1024 * 1024;
/** Room for the form's other fields (range, mapping, date columns, picks) and its boundaries. */
const FORM_FIELDS_MAX = 2 * MB;
const COLUMNS_JSON_MAX = 64 * 1024;
const PICKS_JSON_MAX = FORM_FIELDS_MAX - COLUMNS_JSON_MAX - 64 * 1024;
const MAX_RANGE_DAYS = 366;

const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });
const tooBig = (mb: number) => bad(`The file is larger than ${mb} MB, the File merge limit in Settings.`, 413);

function isoDay(v: unknown): string | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : null;
}

function jsonField(form: FormData, name: string, max: number): { ok: true; value: unknown } | { ok: false } {
  const v = form.get(name);
  if (v === null || v === "") return { ok: true, value: undefined };
  if (typeof v !== "string" || v.length > max) return { ok: false };
  try { return { ok: true, value: JSON.parse(v) }; } catch { return { ok: false }; }
}

async function handlePOST(req: NextRequest) {
  const { error, permissions } = await getSession();
  if (error) return error;
  const settings = mergeSettingsFromRow(await prisma.mergeSettings.findUnique({ where: { id: "default" } }) as Record<string, unknown> | null);
  if (!mayMerge(permissions ?? [], settings)) return bad("You don't have permission to merge the schedule with a file.", 403);

  const cap = settings.maxUploadMb * MB + FORM_FIELDS_MAX;
  const declared = Number(req.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > cap) return tooBig(settings.maxUploadMb);
  const body = await readCapped(req, cap);
  if (!body) return tooBig(settings.maxUploadMb);
  let form: FormData;
  try {
    form = await new Response(body, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
  } catch {
    return bad("Send the file as a form upload.");
  }

  const file = form.get("file");
  if (!(file instanceof Blob) || file.size === 0) return bad("Choose a file to merge with.");
  if (file.size > settings.maxUploadMb * MB) return tooBig(settings.maxUploadMb);
  const fileName = typeof (file as File).name === "string" && (file as File).name ? (file as File).name : "upload";

  const start = isoDay(form.get("rangeStart"));
  const end = isoDay(form.get("rangeEnd"));
  if (!start || !end) return bad("Choose the dates to merge.");
  if (end < start) return bad("The last date is before the first.");
  const days = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000 + 1;
  if (days > MAX_RANGE_DAYS) return bad(`Merge at most ${MAX_RANGE_DAYS} days at a time.`);

  const fileIdRaw = form.get("fileId");
  const fileId = typeof fileIdRaw === "string" && fileIdRaw ? fileIdRaw.slice(0, 64) : null;

  const columns = jsonField(form, "columns", COLUMNS_JSON_MAX);
  if (!columns.ok || (columns.value !== undefined && (typeof columns.value !== "object" || columns.value === null || Array.isArray(columns.value)))) {
    return bad("The column mapping could not be read. Choose the columns again.");
  }
  const dateColsJson = jsonField(form, "dateCols", 64 * 1024);
  const dateCols = dateColsJson.ok && dateColsJson.value !== undefined ? parseDateCols(dateColsJson.value, settings.maxSheets) : undefined;
  if (!dateColsJson.ok || dateCols === null) return bad("The chosen date columns could not be read. Choose them again.");
  const picksJson = jsonField(form, "picks", PICKS_JSON_MAX);
  const picks = picksJson.ok && picksJson.value !== undefined ? parsePicks(picksJson.value) : undefined;
  if (!picksJson.ok || picks === null) return bad("The picks could not be read. Reload the review and try again.");

  const r = await runReview({
    fileName,
    bytes: new Uint8Array(await file.arrayBuffer()),
    range: { start, end },
    fileId,
    columns: columns.value as Record<string, unknown> | undefined,
    dateCols,
    picks,
    settings,
  });
  if (!r.ok) return bad(r.error, r.status);
  return NextResponse.json(r.review);
}

export const POST = gated(handlePOST);
