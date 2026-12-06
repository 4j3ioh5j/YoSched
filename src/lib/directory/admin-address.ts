import { SLUG_RE } from "@/lib/address";
import { companyIdByAddress, scheduleIdByAddress } from "./addresses";

// Card #733: the Admin pages are addressed by names (/admin/<company>/<schedule>), never by ids. A
// page reads what the login manages first (manageOverview), then finds the company and schedule in
// THAT list: an address can only ever show something the login already manages. An old address
// (after a rename) forwards to the current one, but only for a company or schedule in that list, so
// a page never reveals the new address of something the login doesn't manage. Retired addresses are
// never given to another company or schedule (card #683), so a forward can't land on a different one.

type Co = { id: string; slug: string };
type Sc = { id: string; companyId: string; slug: string };
export type AdminTarget<C extends Co, S extends Sc> =
  | { kind: "found"; company: C; schedule?: S }
  | { kind: "redirect"; to: string }
  | { kind: "notFound" };

export async function resolveAdminAddress<C extends Co, S extends Sc>(o: { companies: C[]; schedules: S[] }, companyParam: string, scheduleParam?: string): Promise<AdminTarget<C, S>> {
  if (!SLUG_RE.test(companyParam) || (scheduleParam !== undefined && !SLUG_RE.test(scheduleParam))) return { kind: "notFound" };
  let moved = false;
  let company = o.companies.find((c) => c.slug === companyParam);
  if (!company) {
    const id = await companyIdByAddress(companyParam);
    company = id ? o.companies.find((c) => c.id === id) : undefined;
    if (!company) return { kind: "notFound" };
    moved = true;
  }
  if (scheduleParam === undefined) return moved ? { kind: "redirect", to: `/admin/${company.slug}` } : { kind: "found", company };
  const inCompany = (s: S) => s.companyId === company.id;
  let schedule = o.schedules.find((s) => inCompany(s) && s.slug === scheduleParam);
  if (!schedule) {
    const id = await scheduleIdByAddress(company.id, scheduleParam);
    schedule = id ? o.schedules.find((s) => inCompany(s) && s.id === id) : undefined;
    if (!schedule) return { kind: "notFound" };
    moved = true;
  }
  return moved ? { kind: "redirect", to: `/admin/${company.slug}/${schedule.slug}` } : { kind: "found", company, schedule };
}

/** Card #733: where an old Admin address by ids (/schedules/companies/<id>/<id>) leads now, or null
 *  when the login doesn't manage that company, or the schedule isn't that company's. */
export function adminPathById(o: { companies: Co[]; schedules: Sc[] }, companyId?: string, scheduleId?: string): string | null {
  if (companyId === undefined) return "/admin";
  const company = o.companies.find((c) => c.id === companyId);
  if (!company) return null;
  if (scheduleId === undefined) return `/admin/${company.slug}`;
  const schedule = o.schedules.find((s) => s.id === scheduleId && s.companyId === company.id);
  return schedule ? `/admin/${company.slug}/${schedule.slug}` : null;
}
