import { NextRequest } from "next/server";
import { gated } from "@/lib/write-gate";
import { readMergeForm, bad } from "@/lib/merge-form";
import { previewExport } from "@/lib/merge-export-run";

// Card #842: what "Download the merged file" would change in the upload, before the download. The
// same form and rules as the download (login and "who may merge" before the upload is read, caps,
// bounded fields), every step of the download run, and nothing written or recorded.

async function handlePOST(req: NextRequest) {
  const f = await readMergeForm(req);
  if (!f.ok) return f.response;
  const v = f.value;
  const r = await previewExport({ fileName: v.fileName, bytes: v.bytes, range: v.range, settings: v.settings, fileId: v.fileId, columns: v.columns, dateCols: v.dateCols, codes: v.codes, names: v.names });
  if (!r.ok) return bad(r.error, r.status);
  return Response.json({ preview: r.preview }, { headers: { "Cache-Control": "no-store" } });
}

export const POST = gated(handlePOST);
