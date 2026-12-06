import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { erasePreview, eraseRefusalStatus } from "@/lib/directory/erase";

// Card #719 slice 2b: what the "Erase for good" panel shows (server administrators): the name, the address,
// the people who could open only this schedule (or this company's schedules), and for a company its
// schedules and administrators. Refused as the erase itself would be (404 when there is no such one).

async function handleGET(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const url = new URL(req.url);
  const kind = url.searchParams.get("kind");
  const id = url.searchParams.get("id") ?? "";
  if ((kind !== "schedule" && kind !== "company") || !id) return NextResponse.json({ error: "Choose a schedule or a company." }, { status: 400 });
  try {
    return NextResponse.json(await erasePreview(kind, id));
  } catch (e) {
    const status = eraseRefusalStatus(e);
    if (status !== null) return NextResponse.json({ error: (e as Error).message }, { status });
    throw e;
  }
}

export const GET = dirRoute(handleGET);
