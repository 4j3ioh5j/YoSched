import { NextRequest, NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { readMergeForm, bad } from "@/lib/merge-form";
import { runReview } from "@/lib/merge-review-run";

// Card #611 slice 4: read an uploaded schedule file and compare it with YoSched. Nothing is
// written, except (card #1030 S3) that a stamped file's own export is marked as saved. The upload rules (login and "who may merge" first, caps, bounded fields) are shared
// with apply in src/lib/merge-form.ts.

async function handlePOST(req: NextRequest) {
  const f = await readMergeForm(req);
  if (!f.ok) return f.response;
  const v = f.value;
  const r = await runReview({
    user: { id: v.userId, name: v.userName },
    fileName: v.fileName, bytes: v.bytes, range: v.range, fileId: v.fileId,
    columns: v.columns, dateCols: v.dateCols, codes: v.codes, names: v.names, picks: v.picks, settings: v.settings,
    // Card #629: Settings editors may save a header as someone's other name.
    mayRemember: v.permissions.includes("settings:edit"),
  });
  if (!r.ok) return bad(r.error, r.status);
  return NextResponse.json(r.review);
}

export const POST = gated(handlePOST);
