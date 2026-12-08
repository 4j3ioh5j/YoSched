import type { Db } from "./engine";
import { BackupFileError } from "./format";
import { parsePublicAddress } from "../public-address";
import { SLUG_RE } from "../address";

// Card #613 slice 3a: the server's backup (directory format 11) carries the companies frozen for a move
// (yosched_dir.company_moves). A logins restore and a first-run restore replace the table with the file's; an older
// file leaves it as it is. The rows need not name a company in the same file: a row whose company is not here is
// ignored by every reader, and a rebuild brings the company back under the same id. No restore is refused because
// of a move: the freeze checks run only in the guarded writers (company-moves.ts). The restore takes the table's
// lock last, after the other servers' list.

export const COMPANY_MOVES_FORMAT = 11;
const MAX_ENTRIES = 10_000;
const KEYS = ["companyId", "frozenAt", "movedAt", "toAddress", "toCompanySlug", "toName"];
export type CompanyMoveEntry = { companyId: string; toName: string; toAddress: string; frozenAt: string; toCompanySlug: string | null; movedAt: string | null };

export const COMPANY_MOVES_RESTORE_LOCK_SQL = `LOCK TABLE yosched_dir."company_moves" IN EXCLUSIVE MODE`;

const fail = (m: string): never => { throw new BackupFileError(m); };
const isIso = (v: unknown) => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));
const iso = (d: Date | string) => (d instanceof Date ? d : new Date(d)).toISOString();

/** The moves, by company id, or null where the directory has no such table yet (an older schema). */
export async function readCompanyMovesPart(db: Db): Promise<CompanyMoveEntry[] | null> {
  const [{ t }] = await db.query<{ t: string | null }>(`SELECT to_regclass('yosched_dir."company_moves"')::text AS t`);
  if (!t) return null;
  const rows = await db.query<{ companyId: string; toName: string; toAddress: string; frozenAt: Date | string; toCompanySlug: string | null; movedAt: Date | string | null }>(
    `SELECT "companyId", "toName", "toAddress", "frozenAt", "toCompanySlug", "movedAt" FROM yosched_dir."company_moves" ORDER BY "companyId"`);
  return rows.map((r) => ({ companyId: r.companyId, toName: r.toName, toAddress: r.toAddress, frozenAt: iso(r.frozenAt),
    toCompanySlug: r.toCompanySlug, movedAt: r.movedAt === null ? null : iso(r.movedAt) }));
}

/** Format 11 must carry the moves, exactly; older formats must not. */
export function validateCompanyMovesPart(p: { format: number; companyMoves?: unknown }): void {
  const has = Object.prototype.hasOwnProperty.call(p, "companyMoves") && p.companyMoves !== undefined;
  if (p.format < COMPANY_MOVES_FORMAT) {
    if (has) fail("The backup file's contents are not in the expected shape");
    return;
  }
  if (!has || !Array.isArray(p.companyMoves)) fail("The backup's list of companies being moved is missing");
  const list = p.companyMoves as unknown[];
  if (list.length > MAX_ENTRIES) fail("The backup's list of companies being moved is damaged");
  const ids = new Set<string>();
  const bad = () => fail("The backup's list of companies being moved is damaged");
  for (const raw of list) {
    const r = raw as Record<string, unknown>;
    if (!r || typeof r !== "object" || Array.isArray(r) || Object.keys(r).sort().join() !== KEYS.join()) bad();
    if (typeof r.companyId !== "string" || !r.companyId || r.companyId.length > 64) bad();
    if (typeof r.toName !== "string" || !r.toName || r.toName !== r.toName.trim() || r.toName.length > 100) bad();
    if (typeof r.toAddress !== "string" || parsePublicAddress(r.toAddress)?.origin !== r.toAddress) bad();
    if (!isIso(r.frozenAt)) bad();
    // Slice 3c: the switch sets both, or neither.
    if ((r.toCompanySlug === null) !== (r.movedAt === null)) bad();
    if (r.toCompanySlug !== null && (typeof r.toCompanySlug !== "string" || !SLUG_RE.test(r.toCompanySlug))) bad();
    if (r.movedAt !== null && !isIso(r.movedAt)) bad();
    if (ids.has(r.companyId as string)) fail("The backup lists one company's move twice");
    ids.add(r.companyId as string);
  }
}

/** Replace the moves with the file's (format 11 only). In the caller's transaction, which holds the restore's
 *  locks; this takes the table's, last. */
export async function restoreCompanyMovesPart(db: Db, payload: { format: number; companyMoves?: CompanyMoveEntry[] }): Promise<void> {
  if (payload.format < COMPANY_MOVES_FORMAT || !payload.companyMoves) return;
  await db.exec(COMPANY_MOVES_RESTORE_LOCK_SQL);
  await db.exec(`DELETE FROM yosched_dir."company_moves"`);
  if (payload.companyMoves.length) {
    await db.exec(`INSERT INTO yosched_dir."company_moves" ("companyId", "toName", "toAddress", "frozenAt", "toCompanySlug", "movedAt", "updatedAt")
      SELECT x."companyId", x."toName", x."toAddress", x."frozenAt"::timestamptz, x."toCompanySlug", x."movedAt"::timestamptz, now()
      FROM json_to_recordset($1::json) AS x("companyId" text, "toName" text, "toAddress" text, "frozenAt" text, "toCompanySlug" text, "movedAt" text)`,
      JSON.stringify(payload.companyMoves));
  }
}
