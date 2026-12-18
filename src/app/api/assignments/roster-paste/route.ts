import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth-guard";
import { syncRequestApprovalsAfterCommit, visibleRequestChanges } from "@/lib/request-sync";
import { resolveAutoOverride, resolveUpdaterNames } from "@/lib/assignment-attribution";
import { NextRequest, NextResponse } from "next/server";
import { loadDayCaps, lockDayCaps, DAY_CAP_TX, refusalResponse } from "@/lib/day-cap-db";
import { gated } from "@/lib/write-gate";
import { keyBox, onlyKeys } from "@/lib/merge-keyed";

// Paste into a DEDICATED column (ICU/CARD): set each day's roster for one shift type.
// The unit is a per-date GROUP { addStaffIds, removeStaffIds }, and the server enforces
// ALL-OR-NOTHING PER GROUP authoritatively — a whole date is skipped if any involved
// cell is locked, or if applying it would clobber a different shift (a named add already
// holds another shift, or a removal target isn't actually this shift). This guarantees a
// removal can never strip holders the paste couldn't fully replace, even if the client's
// view was stale. Surviving groups apply in ONE transaction. Distinct from /paste (which
// is the staff-cell, one-shift-many-cells path) — that endpoint is untouched.

type Group = { date: string; addStaffIds: string[]; removeStaffIds: string[] };

const MAX_GROUPS = 200; // a paste spans at most a few months of one column
// Card #1037: the involved cells (adds + removes, summed over the groups), as /paste caps its cells. A dedicated
// column holds one or a few people a day, so this is far above real use; it bounds the transaction and the read.
const MAX_CELLS = 2000;

const asUtcDate = (date: string) => new Date(date + "T00:00:00Z");
const dateKey = (d: Date) => d.toISOString().split("T")[0];

async function handlePUT(req: NextRequest) {
  const { error, userId, permissions, staffId: viewerStaffId } = await getSession("schedule:edit");
  if (error) return error;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const shiftTypeId = (body as { shiftTypeId?: unknown })?.shiftTypeId;
  const rawGroups = (body as { groups?: unknown })?.groups;
  if (typeof shiftTypeId !== "string" || !shiftTypeId || !Array.isArray(rawGroups) || rawGroups.length === 0) {
    return NextResponse.json({ error: "Missing fields" }, { status: 400 });
  }
  if (rawGroups.length > MAX_GROUPS) {
    return NextResponse.json({ error: `Too many groups (max ${MAX_GROUPS})` }, { status: 413 });
  }

  const groups: Group[] = [];
  for (const g of rawGroups) {
    const date = g?.date;
    const add = g?.addStaffIds;
    const remove = g?.removeStaffIds;
    if (typeof date !== "string" || !Array.isArray(add) || !Array.isArray(remove)) {
      return NextResponse.json({ error: "Bad group" }, { status: 400 });
    }
    const addStaffIds = [...new Set(add as string[])];
    const removeStaffIds = [...new Set(remove as string[])];
    // A staff can't be both added and removed in the same date — contradictory.
    if (addStaffIds.some((id) => removeStaffIds.includes(id))) {
      return NextResponse.json({ error: "Staff in both add and remove for a date" }, { status: 400 });
    }
    groups.push({ date, addStaffIds, removeStaffIds });
  }
  if (groups.reduce((n, g) => n + g.addStaffIds.length + g.removeStaffIds.length, 0) > MAX_CELLS) {
    return NextResponse.json({ error: `Too many cells (max ${MAX_CELLS})` }, { status: 413 });
  }

  const st = await prisma.shiftType.findUnique({ where: { id: shiftTypeId }, select: { id: true, code: true } });
  if (!st) return NextResponse.json({ error: "Unknown shift type" }, { status: 400 });
  const caps = await loadDayCaps(groups.map((g) => g.date));
  const actorName = userId ? (await resolveUpdaterNames([userId])).get(userId) ?? null : null;

  const applied: { id: string; staffId: string; date: string; shiftTypeId: string; isLocked: boolean; code: string; color: string; source: string; autoMonth: string | null; autoShiftTypeId: string | null; updatedByName: string | null; updatedAt: string }[] = [];
  const cleared: { staffId: string; date: string }[] = [];
  const skippedGroups: { date: string; reason: string }[] = [];

  // The whole decision + write runs under the pasted dates' advisory locks in one
  // transaction (src/lib/day-cap-db.ts), so the per-date roster read below is the
  // truth at the moment of the write. Roster paste keeps its SKIP-PER-GROUP semantics:
  // an over-cap date is skipped with reason "day-full", never a refusal of the paste.
  // All surviving groups apply together (atomic — one unexpected error rolls back every
  // accepted date, and the client treats route failure as "nothing persisted").
  try {
    await prisma.$transaction(async (tx) => {
      await lockDayCaps(tx, groups.map((g) => g.date));

      // Fetch current state for every involved cell once.
      // Card #1037: a box (the involved staff × the date span) and the exact keys, never one OR branch per cell.
      const involved = groups.flatMap((g) =>
        [...g.addStaffIds, ...g.removeStaffIds].map((staffId) => ({ staffId, date: asUtcDate(g.date) }))
      );
      const box = keyBox(involved);
      const existing = box
        ? onlyKeys(await tx.assignment.findMany({
            where: { ...box },
            select: { staffId: true, date: true, shiftTypeId: true, isLocked: true, source: true, autoShiftTypeId: true },
          }), involved)
        : [];
      const stateByKey = new Map(existing.map((e) => [`${e.staffId}:${dateKey(e.date)}`, e]));

      // Per-day cap: a dedicated column (ICU/CARD) may be capped at one holder per day.
      // Compute each date's full CURRENT roster for this shift so we can reject a group
      // whose resulting roster (current − removes + adds) would exceed that day's cap.
      const rosterByDate = new Map<string, Set<string>>();
      if (groups.some((g) => caps.capOf(shiftTypeId, g.date) != null)) {
        const dates = [...new Set(groups.map((g) => g.date))].map(asUtcDate);
        const holders = await tx.assignment.findMany({ where: { date: { in: dates }, shiftTypeId }, select: { staffId: true, date: true } });
        for (const h of holders) {
          const k = dateKey(h.date);
          (rosterByDate.get(k) ?? rosterByDate.set(k, new Set()).get(k)!).add(h.staffId);
        }
      }

      // Decide each group against the authoritative current state. A group survives only if
      // nothing involved is locked and applying it can't clobber a different shift.
      const survivors: { date: string; adds: string[]; removes: string[] }[] = [];
      for (const g of groups) {
        const cur = (staffId: string) => stateByKey.get(`${staffId}:${g.date}`);
        if ([...g.addStaffIds, ...g.removeStaffIds].some((id) => cur(id)?.isLocked)) {
          skippedGroups.push({ date: g.date, reason: "locked" });
          continue;
        }
        const addConflict = g.addStaffIds.some((id) => { const e = cur(id); return e && e.shiftTypeId !== shiftTypeId; });
        const removeDrift = g.removeStaffIds.some((id) => { const e = cur(id); return !e || e.shiftTypeId !== shiftTypeId; });
        if (addConflict || removeDrift) {
          skippedGroups.push({ date: g.date, reason: "conflict" });
          continue;
        }
        // Per-day cap: would the resulting roster (current − removes + adds) overflow?
        const cap = caps.capOf(shiftTypeId, g.date);
        if (cap != null) {
          const roster = new Set(rosterByDate.get(g.date) ?? []);
          for (const id of g.removeStaffIds) roster.delete(id);
          for (const id of g.addStaffIds) roster.add(id);
          if (roster.size > cap) {
            skippedGroups.push({ date: g.date, reason: "day-full" });
            continue;
          }
        }
        survivors.push({ date: g.date, adds: g.addStaffIds, removes: g.removeStaffIds });
      }

      for (const s of survivors) {
        for (const staffId of s.adds) {
          const a = await tx.assignment.upsert({
            where: { staffId_date: { staffId, date: asUtcDate(s.date) } },
            update: { shiftTypeId, source: "manual", autoShiftTypeId: resolveAutoOverride(stateByKey.get(`${staffId}:${s.date}`) ?? null, shiftTypeId), updatedBy: userId },
            create: { staffId, date: asUtcDate(s.date), shiftTypeId, source: "manual", updatedBy: userId },
            include: { shiftType: true },
          });
          applied.push({ id: a.id, staffId: a.staffId, date: s.date, shiftTypeId: a.shiftTypeId, isLocked: a.isLocked, code: a.shiftType.code, color: a.shiftType.color ?? "#6b7280", source: a.source, autoMonth: a.autoMonth, autoShiftTypeId: a.autoShiftTypeId, updatedByName: actorName, updatedAt: a.updatedAt.toISOString() });
        }
        for (const staffId of s.removes) {
          // Scope the delete to THIS shift (defense-in-depth; the conflict check already
          // guaranteed it) so a different shift can never be deleted.
          await tx.assignment.deleteMany({ where: { staffId, date: asUtcDate(s.date), shiftTypeId } });
          cleared.push({ staffId, date: s.date });
        }
      }
    }, DAY_CAP_TX);
  } catch (e) {
    // Nothing persisted (the transaction rolled back): the arrays filled inside it
    // must not be reported either.
    const refused = refusalResponse(e, caps);
    if (refused) return refused;
    throw e;
  }

  // Request-approval sync over the UNION of applied + cleared. Non-fatal post-commit.
  const requestChanges = await syncRequestApprovalsAfterCommit("roster-paste", [...applied.map((a) => ({ staffId: a.staffId, date: a.date })), ...cleared], userId);

  return NextResponse.json({ applied, cleared, skippedGroups, requestChanges: visibleRequestChanges(requestChanges, { permissions: permissions!, staffId: viewerStaffId ?? null }) });
}

export const PUT = gated(handlePUT);
