import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { exclusiveRoute } from "@/lib/write-gate";
import { restoreBackup } from "@/lib/backup/service";
import { readUpload, refusal } from "../http";
import { CONFIRM_WORD } from "@/lib/backup/reminder";
import { settingsRecheck } from "@/lib/backup/restore-recheck";
import { refuseIfScheduleMoving } from "@/lib/directory/company-moves";
import { resolveSchedule } from "@/lib/schedule-context";

// Card #314: replace this schedule's data with a backup file (card #679: one schedule, not the logins). The admin types REPLACE to confirm;
// what is there now is saved on the server first.

async function handlePOST(req: Request) {
  const { error, actor, loginId } = await getSession("data:backup");
  if (error) return error;
  // Card #613 3a: a schedule of a company frozen for its move is never restored (423), before reading the file.
  await refuseIfScheduleMoving((await resolveSchedule()).id);
  const up = await readUpload(req);
  if (up instanceof NextResponse) return up;
  if (up.form.get("confirm") !== CONFIRM_WORD) return NextResponse.json({ error: `Type ${CONFIRM_WORD} to confirm` }, { status: 400 });
  try {
    // Card #753 F: the caller checked again inside the restore; the server's sign-in rules only if a Server Admin.
    const { counts, safetyFile, signInRulesSkipped } = await restoreBackup(up.bytes, up.passphrase, "replace", up.keyFile, undefined,
      { serverSettings: { loginId }, recheck: settingsRecheck(actor) });
    console.log(`[backup] restore (replace) committed: ${Object.values(counts).reduce((a, b) => a + b, 0)} rows; safety file ${safetyFile}`);
    return NextResponse.json({ ok: true, counts, safetyFile: safetyFile ? safetyFile.split("/").pop() : null, signInRulesSkipped });
  } catch (e) {
    return refusal(e);
  }
}

export const POST = exclusiveRoute(handlePOST);
