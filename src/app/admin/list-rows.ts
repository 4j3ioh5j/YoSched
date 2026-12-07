import type { ThisServer } from "@/lib/directory/server-overview";
import { ADMIN_PATH, adminHref } from "./admin-path";

// Card #613: the rows of the Servers and Companies lists (the Admin home and the All pages). Plain (no
// "use client"): server pages and the companies view both build them.

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const THIS_SERVER_HREF = `${ADMIN_PATH}/server`;
export const ALL_SERVERS_HREF = `${ADMIN_PATH}/servers`;
export const ALL_COMPANIES_HREF = `${ADMIN_PATH}/companies`;

export function thisServerRow(s: ThisServer, address: string | null, companies: number) {
  return {
    key: s.id, href: THIS_SERVER_HREF, name: s.name,
    meta: `This server · ${address ?? "address not set"} · ${count(companies, "company", "companies")} · ${count(s.admins.length, "server administrator", "server administrators")}`,
  };
}

/** A company with its counts, as the companies lists show it. */
export type CompanyListRow = { id: string; slug: string; name: string; schedules: number; admins: number };

export function companyCounts(o: { companies: { id: string; slug: string; name: string }[]; schedules: { companyId: string }[]; admins: { companyId: string }[] }): CompanyListRow[] {
  return o.companies.map((c) => ({ id: c.id, slug: c.slug, name: c.name,
    schedules: o.schedules.filter((s) => s.companyId === c.id).length, admins: o.admins.filter((a) => a.companyId === c.id).length }));
}

export function companyRows(companies: CompanyListRow[]) {
  return companies.map((c) => ({ key: c.id, href: adminHref(c.slug), name: c.name,
    meta: `${c.slug} · ${count(c.schedules, "schedule", "schedules")} · ${count(c.admins, "administrator", "administrators")}` }));
}
