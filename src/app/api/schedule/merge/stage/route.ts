import { NextRequest, NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { readMergeForm, bad } from "@/lib/merge-form";
import { stageMerge } from "@/lib/merge-stage";
import { FILE_NAME_MAX, fileLabelOf } from "@/lib/merge-store";

// Card #648 slice 1: "Show on the schedule". The same form as Apply, without picks: the server
// compares the file again and stores its differences as pending cells of one import (see
// src/lib/merge-stage.ts). Nothing on the schedule changes, so no request approvals move.

const KEY = /^[A-Za-z0-9-]{1,64}$/;

async function handlePOST(req: NextRequest) {
  const f = await readMergeForm(req);
  if (!f.ok) return f.response;
  const v = f.value;
  const stageKey = v.form.get("stageKey");
  if (typeof stageKey !== "string" || !KEY.test(stageKey)) return bad("Reload the review and try again.");
  const importRaw = v.form.get("importKey");
  const importKey = typeof importRaw === "string" && importRaw.length > 0 && importRaw.length <= 20_000 ? importRaw : null;
  const nameRaw = v.form.get("newFileName");
  const newFileName = typeof nameRaw === "string" && nameRaw.trim() ? nameRaw.trim().replace(/\s+/g, " ") : null;
  if (newFileName && newFileName.length > FILE_NAME_MAX) return bad(`Use at most ${FILE_NAME_MAX} characters for the file's name.`);

  const r = await stageMerge({
    fileName: v.fileName, bytes: v.bytes, range: v.range, fileId: v.fileId, columns: v.columns, dateCols: v.dateCols, codes: v.codes, names: v.names, settings: v.settings,
    importKey, stageKey, newFileName, user: { id: v.userId, name: v.userName },
    // Card #1021: a Settings editor's Show remembers the file's column answers and date column.
    mayRemember: v.permissions.includes("settings:edit"),
  });
  if (!r.ok) {
    const { ok: _ok, status, ...rest } = r;
    void _ok;
    return NextResponse.json(rest, { status });
  }
  const { ok: _ok, ...rest } = r;
  void _ok;
  return NextResponse.json({ ...rest, fileLabel: await fileLabelOf(r.fileId) });
}

export const POST = gated(handlePOST);
