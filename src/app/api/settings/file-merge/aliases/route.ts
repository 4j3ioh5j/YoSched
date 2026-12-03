import { NextRequest, NextResponse } from "next/server";
import { advisoryXactLock } from "@/lib/advisory-lock";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { normalizeHeader } from "@/lib/merge-file-match";
import { parseAliases } from "@/lib/merge-layouts";
import { columnHeadersFrom, mergeSettingsFromRow } from "@/lib/merge-settings";
import { MERGE_ALIAS_LOCK_KEY, bad, readBody, stale } from "@/lib/merge-store";

// Card #611 slice 3: the other header names a person's column may carry ("Dr Baker"). A save
// replaces one person's list, and names the list the page loaded (a stale page gets 409).
// Every save takes one lock and checks every other person's initials, name and other names
// inside it, so two saves at once can never give one header to two people.

async function byPerson() {
  const rows = await prisma.mergeStaffAlias.findMany({ orderBy: [{ staffId: "asc" }, { alias: "asc" }], select: { staffId: true, alias: true } });
  const out: Record<string, string[]> = {};
  for (const r of rows) (out[r.staffId] ??= []).push(r.alias);
  return out;
}

async function handleGET() {
  const { error } = await getSession("settings:view");
  if (error) return error;
  return NextResponse.json({ aliases: await byPerson() });
}

class Refused extends Error {}
class Stale extends Error {}

async function handlePUT(req: NextRequest) {
  const { error } = await getSession("settings:edit");
  if (error) return error;
  const body = await readBody(req);
  if (!body || typeof body.staffId !== "string") return bad("Choose a person.");
  if (!Array.isArray(body.aliases)) return bad("Send a list of names.");
  const atLoad = body.aliasesAtLoad;
  if (!Array.isArray(atLoad) || !atLoad.every((a) => typeof a === "string")) return bad("Reload the page and try again (the page did not say which names it loaded).");
  const staffId = body.staffId;
  const aliases = body.aliases as unknown[];
  try {
    const saved = await prisma.$transaction(async (tx) => {
      await advisoryXactLock(tx, MERGE_ALIAS_LOCK_KEY);
      const [staff, existing, ded, aggs, counts, settingsRow] = await Promise.all([
        tx.staff.findMany({ select: { id: true, initials: true, name: true } }),
        tx.mergeStaffAlias.findMany({ select: { staffId: true, alias: true } }),
        tx.shiftType.findMany({ where: { dedicatedColumn: true }, select: { code: true } }),
        tx.printAggregateColumn.findMany({ select: { label: true } }),
        tx.countColumn.findMany({ select: { label: true } }),
        tx.mergeSettings.findUnique({ where: { id: "default" } }),
      ]);
      // Card #628: an other name may not equal one of the file's column headers (review #3753).
      const headers = columnHeadersFrom(mergeSettingsFromRow(settingsRow as Record<string, unknown> | null), {
        dedicatedCodes: ded.map((d) => d.code), aggLabels: aggs.map((a) => a.label), countLabels: counts.map((c) => c.label),
      });
      const now = existing.filter((a) => a.staffId === staffId).map((a) => a.alias).sort();
      if (JSON.stringify(now) !== JSON.stringify([...(atLoad as string[])].sort())) throw new Stale();
      const people = staff.map((s) => ({ ...s, aliases: existing.filter((a) => a.staffId === s.id).map((a) => a.alias) }));
      const parsed = parseAliases(staffId, aliases, people, headers);
      if (!parsed.ok) throw new Refused(parsed.error);
      await tx.mergeStaffAlias.deleteMany({ where: { staffId } });
      if (parsed.value.length) {
        await tx.mergeStaffAlias.createMany({ data: parsed.value.map((alias) => ({ staffId, alias, normalized: normalizeHeader(alias) })) });
      }
      return parsed.value;
    }, { timeout: 15_000, maxWait: 15_000 });
    return NextResponse.json({ staffId, aliases: saved });
  } catch (e) {
    if (e instanceof Refused) return bad(e.message);
    if (e instanceof Stale) return stale("this person's other names");
    throw e;
  }
}

export const GET = gated(handleGET);
export const PUT = gated(handlePUT);
