import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { exclusiveRoute } from "@/lib/write-gate";
import { restoreDirectory } from "@/lib/backup/service";
import { readUpload, refusal } from "../../http";
import { CONFIRM_WORD } from "@/lib/backup/reminder";

// Card #612 S2c: a server administrator replaces every login (and which schedule rows they
// belong to) with a logins backup. They type REPLACE to confirm; the current state is saved on
// the server first, and restoring that copy undoes this. Everyone is signed out.
async function handlePOST(req: Request) {
  const { error, isServerAdmin, loginId, actor } = await getDirectorySession();
  if (error) return error;
  if (!isServerAdmin || !loginId) return NextResponse.json({ error: "Only a server administrator can restore the logins backup" }, { status: 403 });
  const up = await readUpload(req);
  if (up instanceof NextResponse) return up;
  if (up.form.get("confirm") !== CONFIRM_WORD) return NextResponse.json({ error: `Type ${CONFIRM_WORD} to confirm` }, { status: 400 });
  try {
    const r = await restoreDirectory(up.bytes, up.passphrase, up.keyFile, actor);
    console.log(`[backup] logins restore committed: ${r.logins} logins, ${r.linksSet} links set, ${r.unlinked} unlinked, ${r.skippedLinks} skipped, ${r.skippedCompanyAdmins} company administrators skipped; safety file ${r.safetyFile}`);
    return NextResponse.json({ ok: true, ...r });
  } catch (e) {
    return refusal(e);
  }
}

export const POST = exclusiveRoute(handlePOST);
