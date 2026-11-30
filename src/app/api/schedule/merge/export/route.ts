import { NextRequest } from "next/server";
import { gated } from "@/lib/write-gate";
import { readMergeForm, bad } from "@/lib/merge-form";
import { contentDisposition, runExport, type ExportSent } from "@/lib/merge-export-run";
import { prisma } from "@/lib/prisma";

// Card #611 slice 6b-1: the merged file, built from YoSched as it is now (read only). The upload
// rules (login and "who may merge" first, caps, bounded fields) are shared with review and apply.

/** Card #611 slice 6b-2b: one export per download of a named file, with the cells it holds
 *  differently from the upload ("sent, not confirmed"), in its own small write transaction after
 *  the read-only snapshot. A file forgotten meanwhile records nothing; the download still goes. */
async function recordExport(sent: ExportSent, range: { start: string; end: string }, fileName: string) {
  const d = (s: string) => new Date(`${s}T00:00:00Z`);
  try {
    await prisma.$transaction(async (tx) => {
      const e = await tx.mergeExport.create({
        data: { fileId: sent.fileId, rangeStart: d(range.start), rangeEnd: d(range.end), layout: sent.layout, fileName: fileName.slice(0, 200) },
        select: { id: true },
      });
      if (sent.cells.length) {
        await tx.mergeExportCell.createMany({ data: sent.cells.map((c) => ({ exportId: e.id, staffId: c.staffId, date: d(c.date), value: c.value, baselineRevision: c.baselineRevision })) });
      }
    });
  } catch (e) {
    if ((e as { code?: string }).code !== "P2003") throw e;
  }
}

async function handlePOST(req: NextRequest) {
  const f = await readMergeForm(req);
  if (!f.ok) return f.response;
  const v = f.value;
  const r = await runExport({ fileName: v.fileName, bytes: v.bytes, range: v.range, settings: v.settings, fileId: v.fileId, columns: v.columns, dateCols: v.dateCols });
  if (!r.ok) return bad(r.error, r.status);
  if (r.sent) await recordExport(r.sent, v.range, r.name);
  return new Response(r.bytes as unknown as BodyInit, {
    status: 200,
    headers: { "Content-Type": r.mime, "Content-Disposition": contentDisposition(r.name), "Cache-Control": "no-store" },
  });
}

export const POST = gated(handlePOST);
