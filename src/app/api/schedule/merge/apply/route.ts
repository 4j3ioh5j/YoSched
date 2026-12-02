import { NextRequest, NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { readMergeForm, jsonField, bad } from "@/lib/merge-form";
import { applyMerge } from "@/lib/merge-apply";
import { FILE_NAME_MAX, fileLabelOf } from "@/lib/merge-store";
import { PICKS_MAX } from "@/lib/merge-review";
import { syncRequestApprovalsAfterCommit, visibleRequestChanges } from "@/lib/request-sync";

// Card #611 slice 5: apply the picks of a reviewed merge into YoSched (see src/lib/merge-apply.ts
// for every check). The page sends what it showed (each cell's version, the value each pick
// places, the warnings it showed) and a key for this Apply, so a retry after a lost reply gets the
// same merge. Request approvals are synced after the commit, as every assignment writer does.

const KEY = /^[A-Za-z0-9-]{1,64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

function stringMap(v: unknown, ok: (x: unknown) => boolean): Record<string, string | null> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const e = Object.entries(v as Record<string, unknown>);
  if (e.length > PICKS_MAX) return null;
  for (const [k, x] of e) if (k.length > 80 || !(x === null || ok(x))) return null;
  return v as Record<string, string | null>;
}

async function handlePOST(req: NextRequest) {
  const f = await readMergeForm(req);
  if (!f.ok) return f.response;
  const v = f.value;
  if (!v.picks) return bad("Choose what to take from the file.");
  const versions = stringMap((jsonField(v.form, "versions", 2 * 1024 * 1024) as { value?: unknown }).value, (x) => typeof x === "string" && ISO.test(x));
  if (!versions) return bad("The page did not say which version of each cell it showed. Review again.");
  const expectMap = stringMap((jsonField(v.form, "expect", 2 * 1024 * 1024) as { value?: unknown }).value, (x) => typeof x === "string" && x.length > 0 && x.length <= 64);
  if (!expectMap) return bad("The page did not say what each pick places. Review again.");
  const seen = (jsonField(v.form, "seenWarnings", 2 * 1024 * 1024) as { value?: unknown }).value ?? [];
  if (!Array.isArray(seen) || seen.length > PICKS_MAX * 4 || !seen.every((x) => typeof x === "string" && x.length <= 600)) {
    return bad("The warnings shown could not be read. Review again.");
  }
  const applyKey = v.form.get("applyKey");
  if (typeof applyKey !== "string" || !KEY.test(applyKey)) return bad("Reload the review and try again.");
  const importRaw = v.form.get("importKey");
  const importKey = typeof importRaw === "string" && importRaw.length > 0 && importRaw.length <= 20_000 ? importRaw : null;
  const nameRaw = v.form.get("newFileName");
  const newFileName = typeof nameRaw === "string" && nameRaw.trim() ? nameRaw.trim().replace(/\s+/g, " ") : null;
  if (newFileName && newFileName.length > FILE_NAME_MAX) return bad(`Use at most ${FILE_NAME_MAX} characters for the file's name.`);

  const r = await applyMerge({
    fileName: v.fileName, bytes: v.bytes, range: v.range, fileId: v.fileId, columns: v.columns, dateCols: v.dateCols, codes: v.codes, names: v.names, settings: v.settings,
    picks: v.picks, versions, expect: expectMap, seenWarnings: seen as string[], applyKey, newFileName, importKey,
    user: { id: v.userId, name: v.userName },
  });
  if (!r.ok) {
    const { ok: _ok, status, ...rest } = r;
    void _ok;
    return NextResponse.json(rest, { status });
  }
  const fileLabel = await fileLabelOf(r.fileId);
  if (r.replay) return NextResponse.json({ replay: true, runId: r.runId, fileId: r.fileId, fileLabel, requestChanges: [] });
  const changes = await syncRequestApprovalsAfterCommit("merge", r.cells, v.userId);
  return NextResponse.json({
    replay: false, runId: r.runId, cells: r.cells.length, fileId: r.fileId, fileLabel,
    requestChanges: visibleRequestChanges(changes, { permissions: v.permissions, staffId: v.staffId }),
  });
}

export const POST = gated(handlePOST);
