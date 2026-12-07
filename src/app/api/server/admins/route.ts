import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { addServerAdminByEmail } from "@/lib/directory/logins";
import { readSmallJson } from "@/app/api/backup/http";
import { serverAdminRefusal, MAX_BODY } from "./shared";

// Card #802: make a person who already signs in here a server administrator (server administrators only; the
// session is checked before the body is read, and the write rechecks it under its locks).
async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await readSmallJson(req, MAX_BODY);
  if (body instanceof NextResponse) return body;
  if (typeof body.email !== "string" || body.email.length === 0) return NextResponse.json({ error: "Give the email the person signs in with." }, { status: 400 });
  try {
    return NextResponse.json(await addServerAdminByEmail(r.actor, body.email), { status: 201 });
  } catch (e) {
    return serverAdminRefusal(e);
  }
}

export const POST = dirRoute(handlePOST);
