import type { Client } from "pg";
import { assertCompanyNotMoving, viaTx } from "./company-moves";
import { dirPrisma } from "./client";
import { dirWrite, type ActorClaims, type DirTx } from "./dir-write";
import { COMPANY_ONLY_RESERVED, RESERVED_SEGMENTS, SLUG_RE } from "@/lib/address";
import { isUniqueViolation } from "./db-errors";

// Card #612 S4: companies and company administrators. A company administrator makes and copies
// schedules in that company and gives or takes away access to them on the manage-access page. The
// role is no access to any schedule's data by itself. Creating a company and adding or removing
// a company administrator are for server administrators only (owner decision #87: only they
// manage who holds authority over sign-ins), each in one directory write (dirWrite: the one lock
// order, and the actor's session rechecked under the lock). Every write to company_admins is in
// this file (a source test checks it).

export class CompanyInputError extends Error {
  constructor(message: string) { super(message); this.name = "CompanyInputError"; }
}
export class CompanySlugTakenError extends Error {
  constructor() { super("That address is taken or was used before."); this.name = "CompanySlugTakenError"; }
}
export class UnknownLoginError extends Error {
  constructor() { super("A server administrator must create this login first."); this.name = "UnknownLoginError"; }
}
import { CompanyDeletedError } from "./deleted-errors";
export { CompanyDeletedError };

export class NotCompanyAdminError extends Error {
  constructor() { super("You are no longer an administrator of this company."); this.name = "NotCompanyAdminError"; }
}

type Db = Pick<DirTx, "$queryRawUnsafe">;

/** The SQL that says whether login $1 may manage company $2 while it is active: a server administrator, or
 *  an administrator of that company. Card #612 S5b: a company that isn't active (one being imported) is
 *  managed by nobody, server administrators included, so nothing can be made in it from outside the import.
 *  Card #719: nor a deleted company (until a server administrator restores it). */
export const CAN_MANAGE_COMPANY_SQL = `SELECT 1 FROM yosched_dir."logins" l JOIN yosched_dir."companies" c ON c."id" = $2 AND c."status" = 'active' AND c."deletedAt" IS NULL
  WHERE l."id" = $1 AND (l."isServerAdmin" OR EXISTS (
  SELECT 1 FROM yosched_dir."company_admins" ca WHERE ca."companyId" = c."id" AND ca."loginId" = l."id"))`;

/** Card #719: CAN_MANAGE_COMPANY_SQL for a company deleted or not. Only the ready flip of a schedule a
 *  rebuild recreates (a server administrator, rechecked in the flip) uses it: a rebuild brings deleted
 *  companies back deleted, and their schedules must still be made. */
export const CAN_MANAGE_COMPANY_ANY_SQL = `SELECT 1 FROM yosched_dir."logins" l JOIN yosched_dir."companies" c ON c."id" = $2 AND c."status" = 'active'
  WHERE l."id" = $1 AND (l."isServerAdmin" OR EXISTS (
  SELECT 1 FROM yosched_dir."company_admins" ca WHERE ca."companyId" = c."id" AND ca."loginId" = l."id"))`;

/** May this login manage this company (make schedules, give access)? */
export async function canManageCompany(loginId: string, companyId: string, db: Db = dirPrisma()): Promise<boolean> {
  return (await db.$queryRawUnsafe<unknown[]>(CAN_MANAGE_COMPANY_SQL, loginId, companyId)).length > 0;
}

export type ManagedCompany = { id: string; slug: string; name: string };

/** The active companies this login manages: every one for a server administrator, otherwise the
 *  ones it administers. Sorted by name. Card #719: never a deleted one. */
export async function managedCompanies(loginId: string): Promise<ManagedCompany[]> {
  const rows = await dirPrisma().$queryRawUnsafe<ManagedCompany[]>(
    `SELECT c."id", c."slug", c."name" FROM yosched_dir."companies" c
      WHERE c."status" = 'active' AND c."deletedAt" IS NULL AND (
        EXISTS (SELECT 1 FROM yosched_dir."logins" l WHERE l."id" = $1 AND l."isServerAdmin")
        OR EXISTS (SELECT 1 FROM yosched_dir."company_admins" ca JOIN yosched_dir."logins" l ON l."id" = ca."loginId"
                    WHERE ca."companyId" = c."id" AND ca."loginId" = $1))
      ORDER BY c."name", c."slug"`, loginId);
  return rows;
}

/** Is this login an administrator of any active company (card #719: not a deleted one)? */
export async function isAnyCompanyAdmin(loginId: string): Promise<boolean> {
  const rows = await dirPrisma().$queryRawUnsafe<unknown[]>(
    `SELECT 1 FROM yosched_dir."company_admins" ca JOIN yosched_dir."companies" c ON c."id" = ca."companyId"
      WHERE ca."loginId" = $1 AND c."status" = 'active' AND c."deletedAt" IS NULL LIMIT 1`, loginId);
  return rows.length > 0;
}

export type CompanyAdminRow = { companyId: string; loginId: string; email: string | null; name: string };

/** Every company's administrators (their logins' email and name), for the manage page. */
export async function listCompanyAdmins(companyIds: string[]): Promise<CompanyAdminRow[]> {
  if (!companyIds.length) return [];
  return dirPrisma().$queryRawUnsafe<CompanyAdminRow[]>(
    `SELECT ca."companyId", ca."loginId", l."email", l."name" FROM yosched_dir."company_admins" ca
       JOIN yosched_dir."logins" l ON l."id" = ca."loginId"
      WHERE ca."companyId" = ANY($1::text[]) ORDER BY l."name", l."email"`, companyIds);
}

/** Check a new company's name and address. */
export function checkCompanyInput(body: { name?: unknown; slug?: unknown }): { name: string; slug: string } | { error: string } {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const slug = typeof body.slug === "string" ? body.slug.trim().toLowerCase() : "";
  if (!name || name.length > 100) return { error: "Give the company a name (at most 100 characters)." };
  if (!SLUG_RE.test(slug)) return { error: "The address may use lowercase letters, digits and dashes, and starts with a letter or digit." };
  if (RESERVED_SEGMENTS.has(slug) || COMPANY_ONLY_RESERVED.has(slug)) return { error: "That address is reserved. Choose another." };
  return { name, slug };
}

/** A server administrator makes a company. */
export async function createCompany(actor: ActorClaims, input: { name: string; slug: string }): Promise<ManagedCompany> {
  const checked = checkCompanyInput(input);
  if ("error" in checked) throw new CompanyInputError(checked.error);
  try {
    return await dirWrite({ actor, requireServerAdmin: true, logins: [], companies: [] }, async (tx) =>
      tx.company.create({ data: { name: checked.name, slug: checked.slug }, select: { id: true, slug: true, name: true } }));
  } catch (e) {
    if (isUniqueViolation(e)) throw new CompanySlugTakenError();
    throw e;
  }
}

/** A server administrator makes an existing login (by email) an administrator of a company. */
export async function addCompanyAdmin(actor: ActorClaims, companyId: string, email: string): Promise<{ loginId: string }> {
  // The same lookup sign-in uses: the email exactly as stored (only the edges trimmed), never lowercased (S4 r1).
  const target = await dirPrisma().login.findUnique({ where: { email: email.trim() }, select: { id: true } });
  if (!target) throw new UnknownLoginError();
  // Card #690: the company row is locked before the logins (companies: [id]), as renameCompany does. The
  // role insert's foreign-key check holds that row too; taken after the logins, it deadlocked with a rename.
  return dirWrite({ actor, requireServerAdmin: true, logins: [target.id], companies: [companyId], moves: "guard" }, async (tx, ctx) => {
    await assertCompanyNotMoving(viaTx(tx), companyId); // card #613 3a
    if (!ctx.logins.has(target.id)) throw new UnknownLoginError(); // deleted since the lookup
    const company = await tx.company.findUnique({ where: { id: companyId }, select: { status: true, deletedAt: true } });
    if (!company || company.status !== "active") throw new CompanyInputError("Choose a company.");
    if (company.deletedAt) throw new CompanyDeletedError(); // card #719
    await tx.companyAdmin.upsert({
      where: { companyId_loginId: { companyId, loginId: target.id } },
      create: { companyId, loginId: target.id, createdBy: actor.loginId },
      update: {},
    });
    return { loginId: target.id };
  });
}

/** A server administrator removes a company administrator. Returns whether a role was removed. */
export async function removeCompanyAdmin(actor: ActorClaims, companyId: string, loginId: string): Promise<boolean> {
  return dirWrite({ actor, requireServerAdmin: true, logins: [loginId], moves: "guard" }, async (tx) => {
    await assertCompanyNotMoving(viaTx(tx), companyId); // card #613 3a
    return (await tx.companyAdmin.deleteMany({ where: { companyId, loginId } })).count > 0;
  });
}

/** Card #612 S5b: inside a company import's final transaction (on its client), make each of these logins an
 *  administrator of the new company. Each login is held (KEY SHARE) so it can't be deleted before commit; one
 *  deleted since the matching is skipped. Returns the ids that were made administrators. */
export async function insertCompanyAdminsInFlip(client: Client, companyId: string, loginIds: string[], createdBy: string): Promise<string[]> {
  if (!loginIds.length) return [];
  const present = (await client.query<{ id: string }>(
    `SELECT "id" FROM yosched_dir."logins" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR KEY SHARE`, [loginIds])).rows.map((r) => r.id);
  for (const id of present) {
    await client.query(`INSERT INTO yosched_dir."company_admins" ("companyId", "loginId", "createdBy") VALUES ($1, $2, $3)`, [companyId, id, createdBy]);
  }
  return present;
}
