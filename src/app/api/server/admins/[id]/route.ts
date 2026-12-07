import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { removeServerAdmin } from "@/lib/directory/logins";
import { serverAdminRefusal } from "../shared";

// Card #802: stop one login being a server administrator (server administrators only; never the last one). No
// body: the login's id is in the address.
type Ctx = { params: Promise<{ id: string }> };

async function handleDELETE(_req: Request, { params }: Ctx) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const { id } = await params;
  if (!id || id.length > 64) return NextResponse.json({ error: "Reload the page and try again." }, { status: 400 });
  try {
    await removeServerAdmin(r.actor, id);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return serverAdminRefusal(e);
  }
}

export const DELETE = dirRoute(handleDELETE);
