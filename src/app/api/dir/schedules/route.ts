import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { dirPrisma } from "@/lib/directory/client";
import { provisionSchedule, SlugTakenError } from "@/lib/directory/provision";
import { checkScheduleInput } from "@/lib/directory/schedule-input";

// Card #612 S3b: a server administrator makes a new, empty schedule in an existing company. The
// creator gets the schedule's Admin group; nobody else has access until they add people.

async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await req.json().catch(() => null) as { companyId?: unknown; name?: unknown; slug?: unknown } | null;
  const input = checkScheduleInput(body ?? {});
  if ("error" in input) return NextResponse.json({ error: input.error }, { status: 400 });
  const companyId = typeof body?.companyId === "string" ? body.companyId : "";
  const company = companyId ? await dirPrisma().company.findUnique({ where: { id: companyId }, select: { id: true, slug: true } }) : null;
  if (!company) return NextResponse.json({ error: "Choose a company." }, { status: 400 });
  const me = await dirPrisma().login.findUnique({ where: { id: r.actor.loginId }, select: { name: true } });
  try {
    const made = await provisionSchedule({ companyId: company.id, ...input, creator: { loginId: r.actor.loginId, name: me?.name ?? "Administrator" } });
    return NextResponse.json({ id: made.id, address: `${company.slug}/${input.slug}` }, { status: 201 });
  } catch (e) {
    if (e instanceof SlugTakenError) return NextResponse.json({ error: e.message }, { status: 409 });
    throw e;
  }
}

export const POST = dirRoute(handlePOST);
