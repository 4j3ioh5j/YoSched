import type { ThisServer } from "@/lib/directory/server-overview";
import type { OtherServer } from "@/lib/directory/other-servers";
import { movedCompanyHref, otherServerOpenHref } from "@/lib/other-server-href";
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
export type CompanyListRow = { id: string; slug: string; name: string; schedules: number; admins: number; /** Card #613 3a: frozen for a move. */ moving?: boolean;
  /** Card #613 3c: switched to another server: its name and the company's address there. */ movedTo?: { name: string; href: string } };

/** A company's move as the lists need it (listCompanyMoves). */
type MoveOfRow = { switched: boolean; toName: string; toAddress: string; toCompanySlug: string | null };

/** moves: the companies frozen for a move (a set of ids), or (slice 3c) each company's move, so a switched one says
 *  where it went. */
export function companyCounts(o: { companies: { id: string; slug: string; name: string }[]; schedules: { companyId: string }[]; admins: { companyId: string }[] },
  moves: ReadonlySet<string> | ReadonlyMap<string, MoveOfRow> = new Set()): CompanyListRow[] {
  return o.companies.map((c) => {
    const m = moves instanceof Map ? moves.get(c.id) : undefined;
    const movedTo = m?.switched && m.toCompanySlug ? { name: m.toName, href: movedCompanyHref(m.toAddress, m.toCompanySlug) } : undefined;
    return { id: c.id, slug: c.slug, name: c.name,
      schedules: o.schedules.filter((s) => s.companyId === c.id).length, admins: o.admins.filter((a) => a.companyId === c.id).length,
      ...(movedTo ? { movedTo } : moves.has(c.id) ? { moving: true } : {}) };
  });
}

/** Each row opens the company's page here (where a switched company's "Undo the switch" is); a switched company's
 *  row says where it went, with its address there. */
export function companyRows(companies: CompanyListRow[]) {
  return companies.map((c) => ({ key: c.id, href: adminHref(c.slug), name: c.name,
    meta: `${c.slug} · ${count(c.schedules, "schedule", "schedules")} · ${count(c.admins, "administrator", "administrators")}${c.movedTo ? ` · now at ${c.movedTo.href}` : ""}`,
    ...(c.movedTo ? { tag: `Moved to ${c.movedTo.name}` } : c.moving ? { tag: "Moving" } : {}) }));
}

/** Card #613 slice 2: another server: its name and address, opening its own Admin page at its own address. */
export function otherServerRows(servers: Pick<OtherServer, "id" | "name" | "address">[]) {
  return servers.map((s) => ({ key: s.id, href: otherServerOpenHref(s.address), name: s.name, meta: `${s.address} · sign in there`, external: true }));
}

/** What the page hands the browser about another server (Edit and Remove send updatedAt back). */
export type OtherServerView = { id: string; name: string; address: string; updatedAt: string };
export const otherServerViews = (servers: OtherServer[]): OtherServerView[] =>
  servers.map((s) => ({ id: s.id, name: s.name, address: s.address, updatedAt: s.updatedAt.toISOString() }));
