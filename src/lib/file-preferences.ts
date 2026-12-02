/**
 * Card #648 slice 6: with "Prefer the file's value" (Settings › File merge), each staged file
 * difference still waiting on the schedule is a soft preference for the auto-scheduler. It goes
 * to the engine in its own input (fileProposals), never as a request: the engine reads it only as
 * a tie-break where it weighs soft requests, so it never blocks, freezes or protects a day.
 *
 * Dropped: a person-day where the files disagree (more than one distinct proposal), a cell where
 * one file disagrees with itself (options), a shift that no longer exists, a malformed proposal.
 */
import type { Prisma } from "@/generated/prisma/client";
import type { Proposal } from "./merge-proposal";
import { currentImports } from "./merge-pending";
import { mergeSettingsFromRow } from "./merge-settings";

/** The most file values one run reads; more and none are used (never a partial set). */
export const FILE_PREFS_MAX = 5000;

export type FilePrefCell = { id: string; staffId: string; date: string; proposal: Proposal; proposalKey: string };
/** shiftTypeId null: the file says this person works no shift that day. */
export type FilePreference = { staffId: string; date: string; shiftTypeId: string | null };
export type FilePrefSkipped = { disagree: number; options: number; unknownShift: number };

export function filePreferences(
  cells: readonly FilePrefCell[],
  shiftTypes: readonly { id: string }[],
): { prefs: FilePreference[]; skipped: FilePrefSkipped } {
  const skipped: FilePrefSkipped = { disagree: 0, options: 0, unknownShift: 0 };
  const known = new Set(shiftTypes.map((s) => s.id));
  const sorted = [...cells].sort((a, b) =>
    a.date.localeCompare(b.date) || a.staffId.localeCompare(b.staffId) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const byDay = new Map<string, FilePrefCell[]>();
  for (const c of sorted) {
    const k = `${c.staffId}:${c.date}`;
    byDay.set(k, [...(byDay.get(k) ?? []), c]);
  }
  const prefs: FilePreference[] = [];
  for (const group of byDay.values()) {
    if (new Set(group.map((c) => c.proposalKey)).size > 1) {
      skipped.disagree += group.length;
      continue;
    }
    const c = group[0];
    const p = c.proposal as Partial<Proposal> | null;
    if (p?.kind === "none") prefs.push({ staffId: c.staffId, date: c.date, shiftTypeId: null });
    else if (p?.kind === "shift" && typeof p.id === "string" && p.id) {
      if (known.has(p.id)) prefs.push({ staffId: c.staffId, date: c.date, shiftTypeId: p.id });
      else skipped.unknownShift += 1;
    } else if (p?.kind === "options") skipped.options += 1;
  }
  return { prefs, skipped };
}

type Client = Pick<Prisma.TransactionClient, "mergeSettings" | "mergeImport" | "mergePendingCell">;
const at = (d: string) => new Date(`${d}T00:00:00Z`);

/** The run's file preferences under the File merge setting: nothing (and nothing read) unless it is
 *  "prefer"; the undecided cells of each file's current upload in [start, end]. */
export async function loadFilePreferences(
  db: Client,
  range: { start: string; end: string },
  shiftTypes: readonly { id: string }[],
): Promise<{ fileProposals?: FilePreference[]; inputNotes?: string[] }> {
  const settings = mergeSettingsFromRow(await db.mergeSettings.findUnique({ where: { id: "default" } }) as Record<string, unknown> | null);
  if (settings.fileProposalMode !== "prefer") return {};
  const imports = await currentImports(db);
  if (imports.length === 0) return {};
  const rows = await db.mergePendingCell.findMany({
    where: { importId: { in: imports.map((i) => i.id) }, status: "pending", date: { gte: at(range.start), lte: at(range.end) } },
    orderBy: [{ date: "asc" }, { staffId: "asc" }, { id: "asc" }],
    take: FILE_PREFS_MAX + 1,
    select: { id: true, staffId: true, date: true, proposal: true, proposalKey: true },
  });
  if (rows.length > FILE_PREFS_MAX) return { inputNotes: [`File values not used: more than ${FILE_PREFS_MAX} are waiting.`] };
  const { prefs, skipped } = filePreferences(
    rows.map((r) => ({ id: r.id, staffId: r.staffId, date: r.date.toISOString().slice(0, 10), proposal: r.proposal as Proposal, proposalKey: r.proposalKey })),
    shiftTypes,
  );
  const parts = [`File values preferred: ${prefs.length}`];
  if (skipped.disagree) parts.push(`not used because the files disagree: ${skipped.disagree}`);
  if (skipped.options) parts.push(`not used because a file gives two values: ${skipped.options}`);
  if (skipped.unknownShift) parts.push(`not used because the shift no longer exists: ${skipped.unknownShift}`);
  return { fileProposals: prefs, inputNotes: [`${parts.join("; ")}.`] };
}
