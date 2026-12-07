import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { MAX_KEY_FILE_BYTES } from "@/lib/backup/format";
import { getServerAutoView, verifyServerPendingKey } from "@/lib/backup/server-auto";
import { FORM_OVERHEAD, readCapped, refusal } from "@/app/api/backup/http";

// Card #753 slice A: check the server's new key with its key file and passphrase (as a schedule's:
// ../../../../backup/auto/verify). The size is checked from the header before the body is read, then
// while it is read.
async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const limit = MAX_KEY_FILE_BYTES + FORM_OVERHEAD;
  const tooLarge = () => NextResponse.json({ error: "That isn't a YoSched key file (it is too large)" }, { status: 413 });
  if (Number(req.headers.get("content-length") ?? "0") > limit) return tooLarge();
  const body = await readCapped(req, limit);
  if (body === null) return tooLarge();
  let form: FormData;
  try {
    form = await new Response(body, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
  } catch { return NextResponse.json({ error: "Choose the key file" }, { status: 400 }); }
  const keyfile = form.get("keyfile");
  const passphrase = form.get("passphrase");
  if (!(keyfile instanceof Blob) || keyfile.size === 0 || typeof passphrase !== "string" || !passphrase) {
    return NextResponse.json({ error: "Choose the key file and enter its passphrase" }, { status: 400 });
  }
  if (keyfile.size > MAX_KEY_FILE_BYTES) return tooLarge();
  try {
    await verifyServerPendingKey(r.actor, Buffer.from(await keyfile.arrayBuffer()), passphrase);
  } catch (e) {
    return refusal(e);
  }
  return NextResponse.json(await getServerAutoView());
}

export const POST = dirRoute(handlePOST);
