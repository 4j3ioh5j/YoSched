/**
 * Card #648 slice 2: what the schedule shows of a file's differences ("FM" on the grid).
 *
 * Only the CURRENT open import of each file counts: open, and its generation is the file's import
 * generation (an older upload left open is never current again). Only undecided cells. Each cell
 * carries the LIVE value and version of its schedule cell, so a later decide checks against what
 * the page showed (plan #3812 point 4), and whether YoSched changed the cell since the upload.
 * Card #1019: each cell's agreed value is the file's agreed value NOW (merge_baselines), not the one
 * the upload saw, so the page classes a cell as decide does.
 * Bounded: one more than the limit is read, and a cut-short answer says so.
 */
import type { Prisma } from "@/generated/prisma/client";
import type { PendingView } from "./file-change-marks";

export const PENDING_CELLS_MAX = 3000;
export const PENDING_NOTES_MAX = 1000;
/** The longest span one read covers (the grid asks for one month and its pay-period edges). */
export const PENDING_SPAN_DAYS = 100;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const asDate = (s: string) => new Date(`${s}T00:00:00Z`);
const day = (d: Date) => d.toISOString().slice(0, 10);

export function parsePendingRange(start: string | null, end: string | null): { ok: true; range: { start: string; end: string } } | { ok: false; error: string } {
  const bad = { ok: false as const, error: "Give the days to show as start and end (YYYY-MM-DD)." };
  if (!start || !end || !DAY.test(start) || !DAY.test(end)) return bad;
  const s = asDate(start), e = asDate(end);
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime()) || day(s) !== start || day(e) !== end) return bad;
  if (e < s) return bad;
  if ((e.getTime() - s.getTime()) / 86_400_000 + 1 > PENDING_SPAN_DAYS) return { ok: false, error: `Show at most ${PENDING_SPAN_DAYS} days at a time.` };
  return { ok: true, range: { start, end } };
}

type Client = Pick<Prisma.TransactionClient, "mergeImport" | "mergePendingCell" | "mergePendingNote" | "assignment" | "mergeBaseline">;

/** The current upload of each file: open, and its generation is the file's import generation (an
 *  older upload left open is never current again). Sorted by file name. Card #648 slice 6: the
 *  auto-scheduler's file preferences read the same set. */
export async function currentImports(tx: Pick<Prisma.TransactionClient, "mergeImport">) {
  const open = await tx.mergeImport.findMany({
    where: { closedAt: null },
    select: { id: true, fileId: true, generation: true, fileName: true, createdAt: true, userName: true, notImported: true, file: { select: { name: true, importGeneration: true } } },
  });
  return open
    .filter((i) => i.generation === i.file.importGeneration)
    .sort((a, b) => a.file.name.localeCompare(b.file.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export async function loadPending(tx: Client, range: { start: string; end: string }): Promise<PendingView> {
  const current = await currentImports(tx);
  if (current.length === 0) return { imports: [], cells: [], notes: [], truncated: false };
  const ids = current.map((i) => i.id);
  const dates = { gte: asDate(range.start), lte: asDate(range.end) };
  const [cells, notes] = await Promise.all([
    tx.mergePendingCell.findMany({
      where: { importId: { in: ids }, status: "pending", date: dates },
      orderBy: [{ date: "asc" }, { staffId: "asc" }, { importId: "asc" }],
      take: PENDING_CELLS_MAX + 1,
      select: { id: true, importId: true, staffId: true, date: true, class: true, proposal: true, proposalKey: true, yoschedAtStage: true, yoschedVersion: true, dedIds: true, revision: true },
    }),
    tx.mergePendingNote.findMany({
      where: { importId: { in: ids }, date: dates },
      orderBy: [{ date: "asc" }, { id: "asc" }],
      take: PENDING_NOTES_MAX + 1,
      select: { id: true, importId: true, kind: true, columnId: true, staffId: true, date: true, detail: true },
    }),
  ]);
  const truncated = cells.length > PENDING_CELLS_MAX || notes.length > PENDING_NOTES_MAX;
  const keptCells = cells.slice(0, PENDING_CELLS_MAX);
  const staffIds = [...new Set(keptCells.map((c) => c.staffId))];
  const live = staffIds.length
    ? await tx.assignment.findMany({ where: { staffId: { in: staffIds }, date: dates }, select: { staffId: true, date: true, shiftTypeId: true, updatedAt: true } })
    : [];
  const liveBy = new Map(live.map((a) => [`${a.staffId}|${day(a.date)}`, a]));
  // Card #1019 (review #7339 W): the agreed value as it is NOW (an export confirmation or an Undo may
  // have moved it since the upload), as decide reads it, so the page asks where decide asks.
  const fileOf = new Map(current.map((i) => [i.id, i.fileId]));
  const fileIds = [...new Set(keptCells.map((c) => fileOf.get(c.importId)!))];
  const agreed = staffIds.length
    ? await tx.mergeBaseline.findMany({ where: { fileId: { in: fileIds }, staffId: { in: staffIds }, date: dates }, select: { fileId: true, staffId: true, date: true, value: true } })
    : [];
  const agreedBy = new Map<string, string | null>(agreed.map((b) => [`${b.fileId}|${b.staffId}|${day(b.date)}`, b.value]));

  return {
    imports: current.map((i) => ({ id: i.id, fileId: i.fileId, fileLabel: i.file.name, fileName: i.fileName, stagedAt: i.createdAt.toISOString(), stagedBy: i.userName, notImported: i.notImported })),
    cells: keptCells.map((c) => {
      const d = day(c.date);
      const now = liveBy.get(`${c.staffId}|${d}`);
      const version = now ? now.updatedAt.toISOString() : null;
      const ak = `${fileOf.get(c.importId)}|${c.staffId}|${d}`;
      return {
        id: c.id, importId: c.importId, staffId: c.staffId, date: d, class: c.class, proposal: c.proposal as PendingView["cells"][number]["proposal"], proposalKey: c.proposalKey,
        baselineKnown: agreedBy.has(ak), baseline: agreedBy.get(ak) ?? null, yoschedAtStage: c.yoschedAtStage, dedIds: c.dedIds, revision: c.revision,
        now: now?.shiftTypeId ?? null, version, changedSince: (c.yoschedVersion ?? null) !== version,
      };
    }),
    notes: notes.slice(0, PENDING_NOTES_MAX).map((n) => ({ id: n.id, importId: n.importId, kind: n.kind, columnId: n.columnId, staffId: n.staffId, date: day(n.date), detail: n.detail })),
    truncated,
  };
}
