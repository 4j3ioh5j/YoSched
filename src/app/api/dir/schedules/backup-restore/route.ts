import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute, exclusiveRoute } from "@/lib/write-gate";
import { FORM_OVERHEAD, readCapped, refusal } from "@/app/api/backup/http";
import { MAX_UPLOAD_BYTES } from "@/lib/backup/service";
import { CONFIRM_WORD } from "@/lib/backup/reminder";
import { listScheduleSafety, restoreScheduleAsAdmin, scheduleRestoreAuthority, ScheduleRestoreError, type Authority } from "@/lib/directory/schedule-restore";
import type { ActorClaims } from "@/lib/directory/dir-write";

// Card #753 slice F: a Company Admin restores one of their company's schedules, a Server Admin any schedule, from
// the admin schedule page (?scheduleId=). The rights are decided from the session and the address BEFORE the body
// is read; the restore decides them again inside the restore fence and writes a safety copy first.

const ID = /^[a-z0-9]{1,64}$/;

async function who(req: Request): Promise<{ scheduleId: string; actor: ActorClaims; a: Authority } | Response> {
  const r = await getDirectorySession();
  if (r.error) return r.error;
  const scheduleId = new URL(req.url).searchParams.get("scheduleId") ?? "";
  if (!ID.test(scheduleId)) return NextResponse.json({ error: "Choose a schedule." }, { status: 400 });
  try {
    return { scheduleId, actor: r.actor, a: await scheduleRestoreAuthority(r.actor, scheduleId) };
  } catch (e) {
    if (e instanceof ScheduleRestoreError) return NextResponse.json({ error: e.message }, { status: e.status });
    throw e; // a session ended (401) or a deleted/erased schedule (410): the wrapper answers
  }
}

/** This schedule's safety copies. */
async function handleGET(req: Request) {
  const w = await who(req);
  if (w instanceof Response) return w;
  return NextResponse.json({ copies: await listScheduleSafety({ id: w.scheduleId, schemaName: w.a.schemaName }) });
}

/** A file (with its key file, for an automatic one) or `saved` (one of the safety copies), the passphrase, and the
 *  confirm word. */
async function handlePOST(req: Request) {
  const w = await who(req);
  if (w instanceof Response) return w;
  const limit = MAX_UPLOAD_BYTES + FORM_OVERHEAD;
  if (Number(req.headers.get("content-length") ?? "0") > limit) return NextResponse.json({ error: "The file is too large" }, { status: 413 });
  const body = await readCapped(req, limit);
  if (body === null) return NextResponse.json({ error: "The file is too large" }, { status: 413 });
  let form: FormData;
  try {
    form = await new Response(body, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
  } catch { return NextResponse.json({ error: "Choose a backup file" }, { status: 400 }); }
  if (form.get("confirm") !== CONFIRM_WORD) return NextResponse.json({ error: `Type ${CONFIRM_WORD} to confirm` }, { status: 400 });
  const passphrase = form.get("passphrase");
  const saved = form.get("saved");
  const file = form.get("file");
  const key = form.get("keyfile");
  if (typeof passphrase !== "string" || !passphrase || (typeof saved !== "string" && !(file instanceof Blob))) {
    return NextResponse.json({ error: "Choose a backup file and type its passphrase" }, { status: 400 });
  }
  try {
    const r = await restoreScheduleAsAdmin({
      scheduleId: w.scheduleId, actor: w.actor, passphrase,
      ...(typeof saved === "string" ? { savedName: saved } : { bytes: Buffer.from(await (file as Blob).arrayBuffer()) }),
      keyFile: key instanceof Blob && key.size > 0 ? Buffer.from(await key.arrayBuffer()) : null,
    });
    console.log(`[backup] schedule ${w.scheduleId} restored from a ${r.from} file by ${w.a.level === "server" ? "a Server Admin" : "a Company Admin"}; safety file ${r.safetyFile}`);
    return NextResponse.json({ ok: true, ...r });
  } catch (e) {
    if (e instanceof ScheduleRestoreError) return NextResponse.json({ error: e.message }, { status: e.status });
    return refusal(e);
  }
}

export const GET = dirRoute(handleGET);
export const POST = exclusiveRoute(handlePOST);
