import { NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { getConnectorSession } from "@/lib/connector-auth";
import { checkRateLimit } from "@/lib/rate-limit";
import { readCapped } from "@/app/api/backup/http";
import { isZip, readScheduleFile } from "@/lib/merge-file-read";
import { readLimitsFrom } from "@/lib/merge-settings";
import { currentScheduleRef } from "@/lib/schedule-context";
import { getSchedule } from "@/lib/directory/schedules";
import { expiresAtOf, SENT_NAME_HEADER, sentFileName, sha256Hex, storeSentFile, sweepSentFiles, XLSX_TYPE } from "@/lib/connector-file";

// Card #1029 S2: the macro's "Send to YoSched". A connector key only (never the sign-in cookie). The
// workbook is the raw body; its name is in X-YoSched-File-Name. Every check that needs no body comes
// first (the key, a send rate, the type, the declared size); the body is read capped while it streams,
// then it must be a workbook the merge itself can read (the engine's own error otherwise). It becomes
// the person's one sent workbook (the next send replaces it), offered in their Merge with a file dialog.

const MB = 1024 * 1024;
// charset named: the macro's WinHttp decodes the text by it (names with accents).
const HEADERS = { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" };
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: HEADERS });

async function handlePOST(req: Request) {
  const s = await getConnectorSession(req);
  if (!s.ok) return s.response;
  const { settings } = s.value;
  if (!checkRateLimit(`connector-send:${s.value.keyId}`).allowed) {
    return json({ error: "Too many workbooks sent in a minute. Wait a minute and send it again." }, 429);
  }
  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== XLSX_TYPE && type !== "application/octet-stream") return json({ error: "Send an Excel workbook (.xlsx)." }, 415);

  const cap = settings.maxUploadMb * MB;
  const tooBig = () => json({ error: `The workbook is larger than ${settings.maxUploadMb} MB, the File import limit in Settings.` }, 413);
  const declared = Number(req.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > cap) return tooBig();
  const bytes = await readCapped(req, cap);
  if (!bytes) return tooBig();
  if (bytes.length === 0) return json({ error: "The workbook was empty. Send it again." }, 400);
  if (!isZip(bytes)) return json({ error: "Send an Excel workbook (.xlsx)." }, 415);

  const name = sentFileName(req.headers.get(SENT_NAME_HEADER));
  const read = await readScheduleFile(name, bytes, readLimitsFrom(settings));
  if (!read.ok) return json({ error: read.error, code: read.code }, 422);

  const now = new Date();
  await sweepSentFiles(settings.connectorFileHours, now);
  const sha256 = sha256Hex(bytes);
  await storeSentFile({ userId: s.value.userId, keyId: s.value.keyId, name, bytes, sha256, sentAt: now });
  const ref = currentScheduleRef();
  const schedule = ref ? await getSchedule(ref.id) : null;
  return json({
    ok: true, schedule: schedule?.name ?? null, name, size: bytes.length, sheets: read.sheets.length, hours: settings.connectorFileHours,
    // Card #1029 S3: the macro keeps it (with the workbook's full name) to check a later Get is for this very send.
    sha256,
    sentAt: now.toISOString(), expiresAt: expiresAtOf(now, settings.connectorFileHours).toISOString(),
  });
}

export const POST = gated(handlePOST);
