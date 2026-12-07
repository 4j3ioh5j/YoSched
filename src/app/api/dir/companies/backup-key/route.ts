import { NextResponse } from "next/server";
import { dirRoute } from "@/lib/write-gate";
import { createCompanyPendingKey, getCompanyKeyView, removeCompanyKey } from "@/lib/backup/company-key";
import { companyFromQuery, companyKeyCaller, companyKeyRefusal } from "./who";
import { readSmallJson } from "@/app/api/backup/http";

// Card #796 S3: a company's own backup key. GET ?companyId= shows it; POST ?companyId= { passphrase } makes a
// new key and sends its key file (once: it is never kept on the server; the key waits until it is checked,
// ./verify); DELETE ?companyId= { keyId } removes the key the page showed.
// Card #796 S4 (review #5305): the company comes from the address, so who may is decided before the body is
// read; the body is small and capped. The page also sends companyId in the body (an older build reads it
// there); when it does, it must name the same company.

async function handleGET(req: Request) {
  const companyId = new URL(req.url).searchParams.get("companyId") ?? "";
  const who = await companyKeyCaller(companyId);
  if (who.error) return who.error;
  return NextResponse.json(await getCompanyKeyView(companyId), { headers: { "cache-control": "no-store" } });
}

async function handlePOST(req: Request) {
  const at = companyFromQuery(req);
  if (at.error) return at.error;
  const who = await companyKeyCaller(at.companyId);
  if (who.error) return who.error;
  const body = await readSmallJson(req);
  if (body instanceof NextResponse) return body;
  if (body.companyId !== undefined && body.companyId !== at.companyId) return NextResponse.json({ error: "Choose a company." }, { status: 400 });
  const passphrase = typeof body.passphrase === "string" ? body.passphrase : "";
  try {
    const { keyFile, fileName } = await createCompanyPendingKey(who.actor, at.companyId, passphrase);
    return new Response(new Uint8Array(keyFile), {
      status: 200,
      headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${fileName}"`, "cache-control": "no-store" },
    });
  } catch (e) {
    return companyKeyRefusal(e);
  }
}

async function handleDELETE(req: Request) {
  const at = companyFromQuery(req);
  if (at.error) return at.error;
  const who = await companyKeyCaller(at.companyId);
  if (who.error) return who.error;
  const body = await readSmallJson(req);
  if (body instanceof NextResponse) return body;
  if (body.companyId !== undefined && body.companyId !== at.companyId) return NextResponse.json({ error: "Choose a company." }, { status: 400 });
  try {
    await removeCompanyKey(who.actor, at.companyId, body.keyId);
  } catch (e) {
    return companyKeyRefusal(e);
  }
  return NextResponse.json(await getCompanyKeyView(at.companyId), { headers: { "cache-control": "no-store" } });
}

export const GET = dirRoute(handleGET);
export const POST = dirRoute(handlePOST);
export const DELETE = dirRoute(handleDELETE);
