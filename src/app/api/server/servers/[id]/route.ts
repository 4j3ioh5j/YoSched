import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { editOtherServer, removeOtherServer } from "@/lib/directory/other-servers";
import { readSmallJson } from "@/app/api/backup/http";
import { otherServerJson, otherServerRefusal, seenAt, MAX_BODY } from "../shared";

// Card #613 slice 2: edit or remove one other server (server administrators only). The body names the row's
// updatedAt as the page saw it: a row changed since is refused (409), one removed is not found (404).
type Ctx = { params: Promise<{ id: string }> };

async function handlePATCH(req: Request, { params }: Ctx) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await readSmallJson(req, MAX_BODY);
  if (body instanceof NextResponse) return body;
  const { id } = await params;
  const when = seenAt(body.updatedAt);
  if (typeof body.name !== "string" || typeof body.address !== "string" || !when || !id || id.length > 64) {
    return NextResponse.json({ error: "Give the server's name and web address." }, { status: 400 });
  }
  try {
    return NextResponse.json(otherServerJson(await editOtherServer(r.actor, id, { name: body.name, address: body.address }, when)));
  } catch (e) {
    return otherServerRefusal(e);
  }
}

async function handleDELETE(req: Request, { params }: Ctx) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await readSmallJson(req, MAX_BODY);
  if (body instanceof NextResponse) return body;
  const { id } = await params;
  const when = seenAt(body.updatedAt);
  if (!when || !id || id.length > 64) return NextResponse.json({ error: "Reload the page and try again." }, { status: 400 });
  try {
    await removeOtherServer(r.actor, id, when);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return otherServerRefusal(e);
  }
}

export const PATCH = dirRoute(handlePATCH);
export const DELETE = dirRoute(handleDELETE);
