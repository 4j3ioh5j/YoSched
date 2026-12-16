import { NextRequest, NextResponse } from "next/server";
import { advisoryXactLock } from "@/lib/advisory-lock";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { actorName, keptStamps } from "@/lib/merge-pairing";
import { prisma } from "@/lib/prisma";
import { parseAliases } from "@/lib/merge-layouts";
import { forgetPersonAnswers } from "@/lib/merge-file-columns";
import { MERGE_ALIAS_LOCK_KEY, bad, readBody, stale } from "@/lib/merge-store";
import { nameAliasContext } from "@/lib/merge-alias-context";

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
  const sess = await getSession("settings:edit");
  if (sess.error) return sess.error;
  const actor = { id: String(sess.userId ?? ""), name: actorName(sess.session) };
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
      // Card #628: an other name may not equal one of the file's column headers (review #3753).
      const { staff, existing, headers } = await nameAliasContext(tx);
      const now = existing.filter((a) => a.staffId === staffId).map((a) => a.alias).sort();
      if (JSON.stringify(now) !== JSON.stringify([...(atLoad as string[])].sort())) throw new Stale();
      const people = staff.map((s) => ({ ...s, aliases: existing.filter((a) => a.staffId === s.id).map((a) => a.alias) }));
      const parsed = parseAliases(staffId, aliases, people, headers);
      if (!parsed.ok) throw new Refused(parsed.error);
      // Card #993 P3c: an unchanged text keeps who remembered it and when; a text this list now
      // assigns is no longer remembered as Don't import (one meaning per text, same lock).
      const rows = keptStamps(existing.filter((a) => a.staffId === staffId), parsed.value, actor);
      // Card #1022 W2: a text this save adds or removes changes meaning: every file's remembered
      // person answer for it goes (unchanged texts keep theirs).
      const before = new Set(existing.filter((a) => a.staffId === staffId).map((a) => a.normalized));
      const after = new Set(rows.map((r) => r.normalized));
      await forgetPersonAnswers(tx, [...[...before].filter((n) => !after.has(n)), ...[...after].filter((n) => !before.has(n))]);
      await tx.mergeStaffAlias.deleteMany({ where: { staffId } });
      if (rows.length) {
        await tx.mergeStaffAlias.createMany({ data: rows.map((r) => ({ staffId, ...r })) });
        await tx.mergeSkipText.deleteMany({ where: { kind: "name", normalized: { in: rows.map((r) => r.normalized) } } });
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
