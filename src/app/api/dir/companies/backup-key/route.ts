import { NextResponse } from "next/server";
import { dirRoute } from "@/lib/write-gate";
import { createCompanyPendingKey, getCompanyKeyView, removeCompanyKey } from "@/lib/backup/company-key";
import { companyKeyCaller, companyKeyRefusal } from "./who";

// Card #796 S3: a company's own backup key. GET ?companyId= shows it; POST { companyId, passphrase } makes a
// new key and sends its key file (once: it is never kept on the server; the key waits until it is checked,
// ./verify); DELETE { companyId, keyId } removes the key the page showed.

async function handleGET(req: Request) {
  const companyId = new URL(req.url).searchParams.get("companyId") ?? "";
  const who = await companyKeyCaller(companyId);
  if (who.error) return who.error;
  return NextResponse.json(await getCompanyKeyView(companyId), { headers: { "cache-control": "no-store" } });
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const b = await req.json().catch(() => null);
  return b && typeof b === "object" && !Array.isArray(b) ? b as Record<string, unknown> : {};
}

async function handlePOST(req: Request) {
  const body = await readBody(req);
  const companyId = typeof body.companyId === "string" ? body.companyId : "";
  const who = await companyKeyCaller(companyId);
  if (who.error) return who.error;
  const passphrase = typeof body.passphrase === "string" ? body.passphrase : "";
  try {
    const { keyFile, fileName } = await createCompanyPendingKey(who.actor, companyId, passphrase);
    return new Response(new Uint8Array(keyFile), {
      status: 200,
      headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${fileName}"`, "cache-control": "no-store" },
    });
  } catch (e) {
    return companyKeyRefusal(e);
  }
}

async function handleDELETE(req: Request) {
  const body = await readBody(req);
  const companyId = typeof body.companyId === "string" ? body.companyId : "";
  const who = await companyKeyCaller(companyId);
  if (who.error) return who.error;
  try {
    await removeCompanyKey(who.actor, companyId, body.keyId);
  } catch (e) {
    return companyKeyRefusal(e);
  }
  return NextResponse.json(await getCompanyKeyView(companyId), { headers: { "cache-control": "no-store" } });
}

export const GET = dirRoute(handleGET);
export const POST = dirRoute(handlePOST);
export const DELETE = dirRoute(handleDELETE);
