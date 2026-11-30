import { NextRequest } from "next/server";
import { gated } from "@/lib/write-gate";
import { readMergeForm, bad } from "@/lib/merge-form";
import { contentDisposition, runExport } from "@/lib/merge-export-run";

// Card #611 slice 6b-1: the merged file, built from YoSched as it is now (read only). The upload
// rules (login and "who may merge" first, caps, bounded fields) are shared with review and apply.

async function handlePOST(req: NextRequest) {
  const f = await readMergeForm(req);
  if (!f.ok) return f.response;
  const v = f.value;
  const r = await runExport({ fileName: v.fileName, bytes: v.bytes, range: v.range, settings: v.settings, fileId: v.fileId, columns: v.columns, dateCols: v.dateCols });
  if (!r.ok) return bad(r.error, r.status);
  return new Response(r.bytes as unknown as BodyInit, {
    status: 200,
    headers: { "Content-Type": r.mime, "Content-Disposition": contentDisposition(r.name), "Cache-Control": "no-store" },
  });
}

export const POST = gated(handlePOST);
