import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { dirPrisma } from "@/lib/directory/client";
import { SlugTakenError } from "@/lib/directory/provision";
import { copySchedule, CopyNotAllowedError, CopySourceVersionError } from "@/lib/directory/copy-schedule";
import { checkScheduleInput } from "@/lib/directory/schedule-input";

// Card #612 S3b: a server administrator who can back up a schedule copies it into the same company,
// with or without who has access. The copy never carries the source's backup key.

async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await req.json().catch(() => null) as { sourceScheduleId?: unknown; name?: unknown; slug?: unknown; withAccess?: unknown } | null;
  const input = checkScheduleInput(body ?? {});
  if ("error" in input) return NextResponse.json({ error: input.error }, { status: 400 });
  const sourceId = typeof body?.sourceScheduleId === "string" ? body.sourceScheduleId : "";
  const source = sourceId ? await dirPrisma().schedule.findUnique({ where: { id: sourceId }, select: { id: true, companyId: true, status: true, company: { select: { slug: true } } } }) : null;
  if (!source || source.status !== "ready") return NextResponse.json({ error: "Choose a schedule to copy." }, { status: 400 });
  const me = await dirPrisma().login.findUnique({ where: { id: r.actor.loginId }, select: { name: true } });
  try {
    const made = await copySchedule({ sourceScheduleId: source.id, companyId: source.companyId, ...input, withAccess: body?.withAccess === true,
      creator: { loginId: r.actor.loginId, name: me?.name ?? "Administrator" } });
    return NextResponse.json({ id: made.id, address: `${source.company.slug}/${input.slug}` }, { status: 201 });
  } catch (e) {
    if (e instanceof SlugTakenError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (e instanceof CopyNotAllowedError) return NextResponse.json({ error: e.message }, { status: 403 });
    if (e instanceof CopySourceVersionError) return NextResponse.json({ error: e.message }, { status: 503 });
    throw e;
  }
}

export const POST = dirRoute(handlePOST);
