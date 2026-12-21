import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { gated } from "@/lib/write-gate";
import { readMergeForm, readExportLayout, bad } from "@/lib/merge-form";
import { runExport } from "@/lib/merge-export-run";
import { recordExport } from "@/lib/merge-export-record";
import { findOwnSentFile, sha256Hex, sweepSentFiles } from "@/lib/connector-file";
import { buildList, refusalText } from "@/lib/connector-writes";
import { GetRefused, hasGetKey, lockGetList, storeListHook, sweepLists } from "@/lib/connector-get";
import { stampValue } from "@/lib/xlsx-stamp";

// Card #1029 S3: "Prepare for Get from YoSched" (Export dialog, the original file's layout). The sign-in cookie
// only. The workbook must be the one the person's spreadsheet last sent (same sha256), so the old values the macro
// checks are exactly what that workbook held at Send. The export is built and recorded exactly as a download
// ("sent, not confirmed", stamped), but nothing is downloaded: the cells to write, their old values and the anchor
// cells that place them become the person's one Get list, in the same transaction as the export's record.

const NO_STORE = { "Cache-Control": "no-store" };

async function handlePOST(req: NextRequest) {
  const f = await readMergeForm(req);
  if (!f.ok) return f.response;
  const v = f.value;
  const layout = readExportLayout(v.form);
  if (!layout.ok) return layout.response;
  if (layout.value !== "original") return bad("Get from YoSched writes in the original file's layout. Choose it and try again.");
  if (!v.settings.connectorEnabled) return bad("The spreadsheet connector is turned off in Settings › File import.", 403);
  if (!v.loginId) return bad("Sign in again, then try again.", 401);
  const now = new Date();
  await sweepSentFiles(v.settings.connectorFileHours, now);
  await sweepLists(now);
  const sent = await findOwnSentFile({ userId: v.userId, loginId: v.loginId }, v.settings.connectorFileHours, now, false);
  if (!sent) return bad("Nothing sent from your spreadsheet is waiting (it may have expired). Send the workbook again.", 409);
  const sha = sha256Hex(v.bytes);
  if (sha !== sent.sha256) return bad("This is not the workbook your spreadsheet last sent. Choose Use it, or send it again.", 409);

  const stampId = randomUUID();
  const r = await runExport({
    fileName: v.fileName, bytes: v.bytes, range: v.range, settings: v.settings, fileId: v.fileId, columns: v.columns, dateCols: v.dateCols, codes: v.codes, names: v.names,
    layout: "original", stampId, user: { id: v.userId, name: v.userName },
  });
  if (!r.ok) return bad(r.error, r.status);
  if (r.layout !== "original" || !r.targets || r.sent?.stampId !== stampId) {
    return bad("Get from YoSched needs an Excel workbook YoSched knows and can stamp. Use Export instead.");
  }
  const list = buildList({ writes: r.targets.writes, sheets: r.targets.sheets, matched: r.targets.matched, maxCells: v.settings.maxCells });
  if (!list.ok) return bad(refusalText(list));

  let fin;
  try {
    fin = await recordExport(r, v.range, v.settings.fileDays, storeListHook({
      userId: v.userId, loginId: v.loginId, sentSha256: sha, fileName: sent.name, stamp: stampValue(stampId),
      rows: list.rows, cells: list.writes, now, minutes: v.settings.connectorWritesMinutes,
    }), lockGetList(v.userId));
  } catch (err) {
    if (err instanceof GetRefused) return bad(err.message, err.status);
    throw err;
  }
  if (!fin.ok) return bad(fin.error, 500);
  if (!fin.recorded || fin.recorded.id !== stampId) return bad("The file was forgotten in YoSched meanwhile. Import it again.", 409);
  return NextResponse.json({
    ok: true, exportId: stampId, cells: list.writes, fileName: sent.name,
    expiresAt: new Date(now.getTime() + v.settings.connectorWritesMinutes * 60_000).toISOString(),
    getKey: await hasGetKey(v.userId, v.loginId, now),
  }, { headers: NO_STORE });
}

export const POST = gated(handlePOST);
