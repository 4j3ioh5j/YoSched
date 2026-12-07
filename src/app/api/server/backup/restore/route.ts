import { NextResponse } from "next/server";
import { exclusiveRoute } from "@/lib/write-gate";
import { CONFIRM_WORD } from "@/lib/backup/reminder";
import { checkCompanyInput } from "@/lib/directory/company-admin";
import { restoreServerPart, type ServerRestoreInput } from "@/lib/backup/server-restore";
import { choicesField, idField, serverRestoreRefusal, serverUpload } from "@/lib/backup/server-restore-http";

// Card #753 E1: restore ONE part of a server file on Admin › Server: the sign-ins ("signins"), one company
// ("company", companyId, the erased-schedule choices) or one schedule ("schedule", scheduleId). A Server Admin
// types REPLACE; a safety copy of what that part replaces is written first. The restore takes the restore
// fence itself (exclusive), so this route holds no gate meanwhile. Card #753 E2: "server" (the whole server, a
// server safety copy first), "fill" (every rebuilt schedule) and "move" (a company in as a new company).
async function handlePOST(req: Request) {
  const up = await serverUpload(req);
  if (up instanceof NextResponse) return up;
  if (up.form.get("confirm") !== CONFIRM_WORD) return NextResponse.json({ error: `Type ${CONFIRM_WORD} to confirm` }, { status: 400 });
  const base = { bytes: up.bytes, passphrase: up.passphrase, keyFile: up.keyFile, actor: up.actor };
  const part = up.form.get("part");
  let input: ServerRestoreInput;
  if (part === "signins") input = { ...base, part };
  else if (part === "company") {
    const companyId = idField(up.form, "companyId");
    const choices = choicesField(up.form);
    if (!companyId) return NextResponse.json({ error: "Choose a company." }, { status: 400 });
    if (choices === null) return NextResponse.json({ error: "The choices for erased schedules are not readable. Reload the page." }, { status: 400 });
    input = { ...base, part, companyId, choices };
  } else if (part === "schedule") {
    const scheduleId = idField(up.form, "scheduleId");
    if (!scheduleId) return NextResponse.json({ error: "Choose a schedule." }, { status: 400 });
    input = { ...base, part, scheduleId };
  } else if (part === "server" || part === "fill") {
    input = { ...base, part }; // card #753 E2: the whole server; fill every rebuilt schedule
  } else if (part === "move") {
    // Card #753 E2: one company's section as a NEW company (this server's file or another's).
    const companyId = idField(up.form, "companyId");
    if (!companyId) return NextResponse.json({ error: "Choose a company." }, { status: 400 });
    const named = checkCompanyInput({ name: up.form.get("name") ?? undefined, slug: up.form.get("slug") ?? undefined }); // as the D1 import
    if ("error" in named) return NextResponse.json({ error: named.error }, { status: 400 });
    input = { ...base, part, companyId, ...named, withAccess: up.form.get("withAccess") === "true" };
  } else return NextResponse.json({ error: "Choose what to restore from the file." }, { status: 400 });
  try {
    const r = await restoreServerPart(input);
    console.log(`[backup] server file restore committed: ${r.part}${r.part === "company" ? ` ${input.part === "company" ? input.companyId : ""}` : r.part === "schedule" ? ` ${r.scheduleId}` : ""}`);
    return NextResponse.json(r);
  } catch (e) {
    return serverRestoreRefusal(e);
  }
}

export const POST = exclusiveRoute(handlePOST);
