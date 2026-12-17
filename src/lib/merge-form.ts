/**
 * Card #611: the upload the merge's review and apply routes share. Login and "who may merge"
 * are checked BEFORE the upload is read; the upload is capped by the File merge setting while it
 * streams (plus a fixed allowance for the other fields); every field is bounded and checked.
 */
import { NextResponse } from "next/server";
import { getSession } from "./auth-guard";
import { prisma } from "./prisma";
import { readCapped } from "@/app/api/backup/http";
import { MERGE_DENIED, mayMerge, mergeSettingsFromRow, type MergeSettings } from "./merge-settings";
import { parseCodes, parseDateCols, parseNames, parsePicks, type ReviewPick } from "./merge-review";
import { MAX_RANGE_DAYS } from "./merge-months";

const MB = 1024 * 1024;
/** Room for the form's other fields (range, mapping, date columns, picks, versions) and its boundaries. */
export const FORM_FIELDS_MAX = 4 * MB;
const COLUMNS_JSON_MAX = 64 * 1024;
const PICKS_JSON_MAX = MB;

export const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });
const tooBig = (mb: number) => bad(`The file is larger than ${mb} MB, the File import limit in Settings.`, 413);

function isoDay(v: unknown): string | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : null;
}

export function jsonField(form: FormData, name: string, max: number): { ok: true; value: unknown } | { ok: false } {
  const v = form.get(name);
  if (v === null || v === "") return { ok: true, value: undefined };
  if (typeof v !== "string" || v.length > max) return { ok: false };
  try { return { ok: true, value: JSON.parse(v) }; } catch { return { ok: false }; }
}

export type MergeForm = {
  form: FormData;
  settings: MergeSettings;
  userId: string;
  userName: string;
  /** Card #1029 S3: the signed-in login (a connector list is bound to it, as a sent workbook is). */
  loginId: string | null;
  permissions: string[];
  staffId: string | null;
  fileName: string;
  bytes: Uint8Array;
  range: { start: string; end: string };
  fileId: string | null;
  columns?: Record<string, unknown>;
  dateCols?: Record<string, number>;
  picks?: Record<string, ReviewPick>;
  /** Card #629 slice 2: this upload's reading of texts that are no shift code. */
  codes?: Record<string, string>;
  names?: Record<string, string>;
};

/** The upload alone (card #993 P1: the file-months route needs no range): login and "who may
 *  merge" before the body is read, the size cap by declared size and while it streams, a file. */
export type MergeUpload = Pick<MergeForm, "form" | "settings" | "userId" | "userName" | "loginId" | "permissions" | "staffId" | "fileName" | "bytes">;

export async function readMergeUpload(req: Request): Promise<{ ok: true; value: MergeUpload } | { ok: false; response: Response }> {
  const s = await getSession();
  if (s.error) return { ok: false, response: s.error };
  const permissions = s.permissions ?? [];
  const settings = mergeSettingsFromRow(await prisma.mergeSettings.findUnique({ where: { id: "default" } }) as Record<string, unknown> | null);
  if (!mayMerge(permissions, settings)) return { ok: false, response: bad(MERGE_DENIED, 403) };

  const cap = settings.maxUploadMb * MB + FORM_FIELDS_MAX;
  const declared = Number(req.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > cap) return { ok: false, response: tooBig(settings.maxUploadMb) };
  const body = await readCapped(req, cap);
  if (!body) return { ok: false, response: tooBig(settings.maxUploadMb) };
  let form: FormData;
  try {
    form = await new Response(body, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
  } catch {
    return { ok: false, response: bad("Send the file as a form.") };
  }

  const file = form.get("file");
  if (!(file instanceof Blob) || file.size === 0) return { ok: false, response: bad("Choose a file to import.") };
  if (file.size > settings.maxUploadMb * MB) return { ok: false, response: tooBig(settings.maxUploadMb) };
  const fileName = typeof (file as File).name === "string" && (file as File).name ? (file as File).name : "upload";
  const user = (s.session as { user?: { name?: string | null; email?: string | null } } | null)?.user;
  return {
    ok: true,
    value: {
      form, settings, permissions, userId: s.userId as string, loginId: (s.loginId ?? null) as string | null, staffId: (s.staffId ?? null) as string | null,
      userName: (user?.name || user?.email || "A user").slice(0, 120),
      fileName, bytes: new Uint8Array(await file.arrayBuffer()),
    },
  };
}

/** Card #1030 S2: the layout Export asks for (`layout`). Absent (a page from before S2) → null: the Settings
 *  choice applies, as before. Any other value is refused, never read as one of the two. */
export function readExportLayout(form: FormData): { ok: true; value: "original" | "yosched" | null } | { ok: false; response: Response } {
  const v = form.get("layout");
  if (v === null) return { ok: true, value: null };
  if (v === "original" || v === "yosched") return { ok: true, value: v };
  return { ok: false, response: bad("Choose the file's layout again.") };
}

export async function readMergeForm(req: Request): Promise<{ ok: true; value: MergeForm } | { ok: false; response: Response }> {
  const u = await readMergeUpload(req);
  if (!u.ok) return u;
  const { form, settings } = u.value;

  const start = isoDay(form.get("rangeStart"));
  const end = isoDay(form.get("rangeEnd"));
  if (!start || !end) return { ok: false, response: bad("Choose the dates to import.") };
  if (end < start) return { ok: false, response: bad("The last date is before the first.") };
  const days = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000 + 1;
  if (days > MAX_RANGE_DAYS) return { ok: false, response: bad(`Import at most ${MAX_RANGE_DAYS} days at a time.`) };

  const fileIdRaw = form.get("fileId");
  const fileId = typeof fileIdRaw === "string" && fileIdRaw ? fileIdRaw.slice(0, 64) : null;

  const columns = jsonField(form, "columns", COLUMNS_JSON_MAX);
  if (!columns.ok || (columns.value !== undefined && (typeof columns.value !== "object" || columns.value === null || Array.isArray(columns.value)))) {
    return { ok: false, response: bad("The column mapping could not be read. Choose the columns again.") };
  }
  const dateColsJson = jsonField(form, "dateCols", 64 * 1024);
  const dateCols = dateColsJson.ok && dateColsJson.value !== undefined ? parseDateCols(dateColsJson.value, settings.maxSheets) : undefined;
  if (!dateColsJson.ok || dateCols === null) return { ok: false, response: bad("The chosen date columns could not be read. Choose them again.") };
  const picksJson = jsonField(form, "picks", PICKS_JSON_MAX);
  const picks = picksJson.ok && picksJson.value !== undefined ? parsePicks(picksJson.value) : undefined;
  if (!picksJson.ok || picks === null) return { ok: false, response: bad("The picks could not be read. Reload the review and try again.") };

  const codesJson = jsonField(form, "codes", 64 * 1024);
  const codes = codesJson.ok ? parseCodes(codesJson.value) : null;
  if (!codesJson.ok || codes === null) return { ok: false, response: bad("The chosen shift codes could not be read. Choose them again.") };
  const namesJson = jsonField(form, "names", 64 * 1024);
  const names = namesJson.ok ? parseNames(namesJson.value) : null;
  if (!namesJson.ok || names === null) return { ok: false, response: bad("The chosen names could not be read. Choose them again.") };

  return {
    ok: true,
    value: {
      ...u.value, range: { start, end }, fileId,
      columns: columns.value as Record<string, unknown> | undefined, dateCols, picks, codes, names,
    },
  };
}
