import { NextRequest } from "next/server";
import { gated } from "@/lib/write-gate";
import { readMergeForm, readExportLayout, bad } from "@/lib/merge-form";
import { contentDisposition, runExport } from "@/lib/merge-export-run";
import { recordExport } from "@/lib/merge-export-record";
import { randomUUID } from "node:crypto";

// Card #611 slice 6b-1: the merged file, built from YoSched as it is now (read only). The upload
// rules (login and "who may merge" first, caps, bounded fields) are shared with review and apply.

async function handlePOST(req: NextRequest) {
  const f = await readMergeForm(req);
  if (!f.ok) return f.response;
  const v = f.value;
  const layout = readExportLayout(v.form);
  if (!layout.ok) return layout.response;
  const r = await runExport({
    fileName: v.fileName, bytes: v.bytes, range: v.range, settings: v.settings, fileId: v.fileId, columns: v.columns, dateCols: v.dateCols, codes: v.codes, names: v.names, layout: layout.value,
    // Card #1030 S3: the id this export's record gets, carried in the file as its stamp.
    stampId: randomUUID(), user: { id: v.userId, name: v.userName },
  });
  if (!r.ok) return bad(r.error, r.status);
  const fin = await recordExport(r, v.range, v.settings.fileDays);
  if (!fin.ok) return bad(fin.error, 500);
  const { recorded, bytes } = fin;
  return new Response(bytes as unknown as BodyInit, {
    status: 200,
    headers: {
      "Content-Type": r.mime, "Content-Disposition": contentDisposition(r.name), "Cache-Control": "no-store",
      // Card #1030 S2: the layout actually written, on every reply (Export starts no download without "original").
      "X-Export-Layout": r.layout,
      // The dialog adds this download to its "not yet confirmed" list without another Compare.
      ...(recorded ? { "X-Merge-Export-Id": recorded.id, "X-Merge-Export-Cells": String(recorded.cells), "X-Merge-Export-Layout": r.sent!.layout } : {}),
    },
  });
}

export const POST = gated(handlePOST);
