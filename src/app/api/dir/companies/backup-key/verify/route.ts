import { NextResponse } from "next/server";
import { dirRoute } from "@/lib/write-gate";
import { MAX_KEY_FILE_BYTES } from "@/lib/backup/format";
import { getCompanyKeyView, verifyCompanyPendingKey } from "@/lib/backup/company-key";
import { FORM_OVERHEAD, readCapped } from "@/app/api/backup/http";
import { companyKeyCaller, companyKeyRefusal } from "../who";

// Card #796 S3: check a company's new key with its key file and passphrase (?companyId=; a form with keyfile
// and passphrase). Who may is decided before the body is read; the size is checked from the header before the
// body is read, then while it is read.
async function handlePOST(req: Request) {
  const companyId = new URL(req.url).searchParams.get("companyId") ?? "";
  const who = await companyKeyCaller(companyId);
  if (who.error) return who.error;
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
    await verifyCompanyPendingKey(who.actor, companyId, Buffer.from(await keyfile.arrayBuffer()), passphrase);
  } catch (e) {
    return companyKeyRefusal(e);
  }
  return NextResponse.json(await getCompanyKeyView(companyId), { headers: { "cache-control": "no-store" } });
}

export const POST = dirRoute(handlePOST);
