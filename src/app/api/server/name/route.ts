import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { getServerIdentity, setServerName, ServerNameError } from "@/lib/backup/server-auto";

// Card #753 slice A: this server's permanent id and its name (Admin › Server), server administrators only.
async function handleGET() {
  const { error } = await getDirectorySession({ serverAdmin: true });
  if (error) return error;
  return NextResponse.json(await getServerIdentity());
}

async function handlePUT(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = (await req.json().catch(() => null)) as { name?: unknown } | null;
  if (typeof body?.name !== "string") return NextResponse.json({ error: "Give the server a name." }, { status: 400 });
  try {
    await setServerName(r.actor, body.name);
  } catch (e) {
    if (e instanceof ServerNameError) return NextResponse.json({ error: e.message }, { status: 400 });
    throw e; // SessionEndedError → 401, NotServerAdminError → 403 (dirRoute)
  }
  return NextResponse.json(await getServerIdentity());
}

export const GET = dirRoute(handleGET);
export const PUT = dirRoute(handlePUT);
