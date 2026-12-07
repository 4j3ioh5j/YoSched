import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { addOtherServer } from "@/lib/directory/other-servers";
import { readSmallJson } from "@/app/api/backup/http";
import { otherServerJson, otherServerRefusal, MAX_BODY } from "./shared";

// Card #613 slice 2: add another server to this server's list (server administrators only; the session is checked
// before the body is read, and the write rechecks it under its locks).
async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await readSmallJson(req, MAX_BODY);
  if (body instanceof NextResponse) return body;
  if (typeof body.name !== "string" || typeof body.address !== "string") return NextResponse.json({ error: "Give the server's name and web address." }, { status: 400 });
  try {
    return NextResponse.json(otherServerJson(await addOtherServer(r.actor, { name: body.name, address: body.address })), { status: 201 });
  } catch (e) {
    return otherServerRefusal(e);
  }
}

export const POST = dirRoute(handlePOST);
