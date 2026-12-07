import { NextResponse } from "next/server";
import { stat } from "node:fs/promises";
import path from "node:path";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute, exclusiveRoute } from "@/lib/write-gate";
import { CONFIRM_WORD } from "@/lib/backup/reminder";
import { listServerSafety, restoreServerPart, serverSafetyDir } from "@/lib/backup/server-restore";
import { serverRestoreRefusal } from "@/lib/backup/server-restore-http";

// Card #753 E2: the safety copies a whole-server restore keeps on this server (backupRoot()/server-safety).
// GET lists them (name, size, made at); POST "Put the server back" restores one by its name (checked against the
// safety-copy pattern, read only from that folder) with the passphrase it was made with. Server Admin only,
// decided from the session before the body is read.
const FORM_LIMIT = 16 * 1024;

async function admin(): Promise<{ error: NextResponse } | { actor: import("@/lib/directory/dir-write").ActorClaims }> {
  const r = await getDirectorySession();
  if (r.error) return { error: r.error };
  if (!r.isServerAdmin || !r.actor) return { error: NextResponse.json({ error: "Only a server administrator can see the server's safety copies" }, { status: 403 }) };
  return { actor: r.actor };
}

async function handleGET() {
  const a = await admin();
  if ("error" in a) return a.error;
  const names = await listServerSafety();
  const copies = [];
  for (const name of names) {
    const st = await stat(path.join(serverSafetyDir(), name)).catch(() => null);
    if (st) copies.push({ name, bytes: st.size, madeAt: st.mtime.toISOString() });
  }
  return NextResponse.json({ copies });
}

async function handlePOST(req: Request) {
  const a = await admin();
  if ("error" in a) return a.error;
  if (Number(req.headers.get("content-length") ?? "0") > FORM_LIMIT) return NextResponse.json({ error: "Too much data" }, { status: 413 });
  let form: FormData;
  try { form = await req.formData(); } catch { return NextResponse.json({ error: "Choose a safety copy" }, { status: 400 }); }
  const name = form.get("safetyName"), passphrase = form.get("passphrase");
  if (typeof name !== "string" || typeof passphrase !== "string" || !passphrase) return NextResponse.json({ error: "Choose a safety copy and enter its passphrase" }, { status: 400 });
  if (form.get("confirm") !== CONFIRM_WORD) return NextResponse.json({ error: `Type ${CONFIRM_WORD} to confirm` }, { status: 400 });
  try {
    const r = await restoreServerPart({ part: "server", safetyName: name, bytes: Buffer.alloc(0), passphrase, keyFile: null, actor: a.actor });
    console.log(`[backup] server put back from safety copy ${name}`);
    return NextResponse.json(r);
  } catch (e) {
    return serverRestoreRefusal(e);
  }
}

export const GET = dirRoute(handleGET);
export const POST = exclusiveRoute(handlePOST);
