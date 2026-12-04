import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { dirPrisma } from "@/lib/directory/client";
import { canManageCompany, CompanyInputError, NotCompanyAdminError } from "@/lib/directory/company-admin";
import { renameSchedule, ScheduleNotReadyError } from "@/lib/directory/rename";
import { provisionSchedule, SlugTakenError } from "@/lib/directory/provision";
import { checkScheduleInput } from "@/lib/directory/schedule-input";

// Card #612 S3b/S4: a server administrator (or, S4, an administrator of the company) makes a new, empty schedule in an existing company. The
// creator gets the schedule's Admin group; nobody else has access until they add people.

async function handlePOST(req: Request) {
  const r = await getDirectorySession();
  if (r.error) return r.error;
  const body = await req.json().catch(() => null) as { companyId?: unknown; name?: unknown; slug?: unknown } | null;
  const input = checkScheduleInput(body ?? {});
  if ("error" in input) return NextResponse.json({ error: input.error }, { status: 400 });
  const companyId = typeof body?.companyId === "string" ? body.companyId : "";
  const company = companyId ? await dirPrisma().company.findUnique({ where: { id: companyId }, select: { id: true, slug: true } }) : null;
  if (!company) return NextResponse.json({ error: "Choose a company." }, { status: 400 });
  // Card #612 S4: a server administrator, or an administrator of this company (checked again in the ready flip).
  if (!(await canManageCompany(r.actor.loginId, company.id))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const me = await dirPrisma().login.findUnique({ where: { id: r.actor.loginId }, select: { name: true } });
  try {
    const made = await provisionSchedule({ companyId: company.id, ...input, creator: { loginId: r.actor.loginId, name: me?.name ?? "Administrator" } });
    return NextResponse.json({ id: made.id, address: `${company.slug}/${input.slug}` }, { status: 201 });
  } catch (e) {
    if (e instanceof SlugTakenError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (e instanceof NotCompanyAdminError) return NextResponse.json({ error: e.message }, { status: 403 });
    throw e;
  }
}

/** Card #683: a server administrator, or an administrator of the schedule's company, renames a
 *  ready schedule, optionally with a new address. The old address stays reserved for it and
 *  forwards. The authority is checked again under the rename's locks. */
async function handlePATCH(req: Request) {
  const r = await getDirectorySession();
  if (r.error) return r.error;
  const body = await req.json().catch(() => null) as { scheduleId?: unknown; name?: unknown; slug?: unknown } | null;
  const scheduleId = typeof body?.scheduleId === "string" ? body.scheduleId : "";
  const row = scheduleId ? await dirPrisma().schedule.findUnique({ where: { id: scheduleId }, select: { companyId: true } }) : null;
  if (!row) return NextResponse.json({ error: "Choose a schedule." }, { status: 400 });
  const input = checkScheduleInput(body ?? {});
  if ("error" in input) return NextResponse.json({ error: input.error }, { status: 400 });
  if (!(await canManageCompany(r.actor.loginId, row.companyId))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    return NextResponse.json(await renameSchedule(r.actor, { scheduleId, ...input }));
  } catch (e) {
    if (e instanceof SlugTakenError || e instanceof ScheduleNotReadyError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (e instanceof NotCompanyAdminError) return NextResponse.json({ error: e.message }, { status: 403 });
    if (e instanceof CompanyInputError) return NextResponse.json({ error: e.message }, { status: 400 });
    throw e;
  }
}

export const POST = dirRoute(handlePOST);
export const PATCH = dirRoute(handlePATCH);
