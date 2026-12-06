import { RESERVED_SEGMENTS, SLUG_RE } from "@/lib/address";
import { companyIdByAddress } from "./addresses";
import { dirPrisma } from "./client";

// Card #733 slice 2: /<company>/schedules, a company's schedule list. A login sees a company here when
// it manages it (server administrator: every company; company administrator: theirs) or can open one
// of its schedules. Anything else is "not found", the same as an unknown or deleted company, so the
// page never confirms that a company exists. An old address forwards to the current one, but only for
// a company the login can see (retired addresses are never given to another company, card #683).

type Co = { id: string; slug: string; name: string };
type Sc = { id: string; companyId: string; slug: string; name: string };
export type CompanyListRow = { id: string; slug: string; name: string; open: boolean };
export type CompanyListTarget =
  | { kind: "found"; company: Co; manages: boolean; rows: CompanyListRow[] }
  | { kind: "redirect"; to: string }
  | { kind: "notFound" };

/** companies: the active companies (not deleted); managed: the ids the login manages; open: the
 *  schedules the login can open; schedules: every ready schedule that isn't deleted. A company's
 *  administrator sees all of its schedules (open says which they can also open); anyone else only the
 *  ones they can open. */
export async function resolveCompanyList(v: { companies: Co[]; managed: Set<string>; open: Sc[]; schedules: Sc[] }, param: string): Promise<CompanyListTarget> {
  if (!SLUG_RE.test(param) || RESERVED_SEGMENTS.has(param)) return { kind: "notFound" };
  const visible = (c: Co) => v.managed.has(c.id) || v.open.some((s) => s.companyId === c.id);
  let company = v.companies.find((c) => c.slug === param && visible(c));
  if (!company) {
    const id = await companyIdByAddress(param);
    const moved = id ? v.companies.find((c) => c.id === id && visible(c)) : undefined;
    return moved && moved.slug !== param ? { kind: "redirect", to: `/${moved.slug}/schedules` } : { kind: "notFound" };
  }
  const manages = v.managed.has(company.id);
  const openIds = new Set(v.open.filter((s) => s.companyId === company!.id).map((s) => s.id));
  const pool = manages ? v.schedules.filter((s) => s.companyId === company!.id) : v.open.filter((s) => s.companyId === company!.id);
  const rows = pool.map((s) => ({ id: s.id, slug: s.slug, name: s.name, open: openIds.has(s.id) }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug));
  return { kind: "found", company, manages, rows };
}

/** The active companies (card #719: never a deleted or erased one). */
export async function activeCompanies(): Promise<Co[]> {
  return dirPrisma().$queryRawUnsafe<Co[]>(
    `SELECT "id", "slug", "name" FROM yosched_dir."companies" WHERE "status" = 'active' AND "deletedAt" IS NULL ORDER BY "name", "slug"`);
}
