import { NextRequest, NextResponse } from "next/server";
import { advisoryXactLock } from "@/lib/advisory-lock";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { actorName, keptStamps } from "@/lib/merge-pairing";
import { prisma } from "@/lib/prisma";
import { parseCodeAliases } from "@/lib/merge-layouts";
import { MERGE_CODE_ALIAS_LOCK_KEY, bad, readBody, stale } from "@/lib/merge-store";
import { codeAliasContext } from "@/lib/merge-alias-context";

// Card #629 slice 2: other codes a file may write for a shift type ("PREOP" for PRE). A save
// replaces one shift type's list and names the list the page loaded (a stale page gets 409).
// Every save takes one lock; inside it, names left by a deleted shift type are released first
// (review #3726), then every other shift type's codes and other codes are checked, so one text
// can never mean two shifts.

async function byShift() {
  const [types, rows] = await Promise.all([
    prisma.shiftType.findMany({ select: { id: true } }),
    prisma.mergeCodeAlias.findMany({ orderBy: [{ shiftTypeId: "asc" }, { alias: "asc" }], select: { shiftTypeId: true, alias: true } }),
  ]);
  const live = new Set(types.map((t) => t.id));
  const out: Record<string, string[]> = {};
  for (const r of rows) if (live.has(r.shiftTypeId)) (out[r.shiftTypeId] ??= []).push(r.alias);
  return out;
}

async function handleGET() {
  const { error } = await getSession("settings:view");
  if (error) return error;
  return NextResponse.json({ aliases: await byShift() });
}

class Refused extends Error {}
class Stale extends Error {}

async function handlePUT(req: NextRequest) {
  const sess = await getSession("settings:edit");
  if (sess.error) return sess.error;
  const actor = { id: String(sess.userId ?? ""), name: actorName(sess.session) };
  const body = await readBody(req);
  if (!body || typeof body.shiftTypeId !== "string") return bad("Choose a shift type.");
  if (!Array.isArray(body.aliases)) return bad("Send a list of codes.");
  const atLoad = body.aliasesAtLoad;
  if (!Array.isArray(atLoad) || !atLoad.every((a) => typeof a === "string")) return bad("Reload the page and try again (the page did not say which codes it loaded).");
  const shiftTypeId = body.shiftTypeId;
  const aliases = body.aliases as unknown[];
  try {
    const saved = await prisma.$transaction(async (tx) => {
      await advisoryXactLock(tx, MERGE_CODE_ALIAS_LOCK_KEY);
      // Releases the other codes of shift types that no longer exist first.
      const { types, existing } = await codeAliasContext(tx);
      const now = existing.filter((a) => a.shiftTypeId === shiftTypeId).map((a) => a.alias).sort();
      if (JSON.stringify(now) !== JSON.stringify([...(atLoad as string[])].sort())) throw new Stale();
      const withAliases = types.map((t) => ({ ...t, aliases: existing.filter((a) => a.shiftTypeId === t.id).map((a) => a.alias) }));
      const parsed = parseCodeAliases(shiftTypeId, aliases, withAliases);
      if (!parsed.ok) throw new Refused(parsed.error);
      // Card #993 P3c: an unchanged text keeps who remembered it and when; a text this list now
      // assigns is no longer remembered as Don't import (one meaning per text, same lock).
      const rows = keptStamps(existing.filter((a) => a.shiftTypeId === shiftTypeId), parsed.value, actor);
      await tx.mergeCodeAlias.deleteMany({ where: { shiftTypeId } });
      if (rows.length) {
        await tx.mergeCodeAlias.createMany({ data: rows.map((r) => ({ shiftTypeId, ...r })) });
        await tx.mergeSkipText.deleteMany({ where: { kind: "code", normalized: { in: rows.map((r) => r.normalized) } } });
      }
      return parsed.value;
    }, { timeout: 15_000, maxWait: 15_000 });
    return NextResponse.json({ shiftTypeId, aliases: saved });
  } catch (e) {
    if (e instanceof Refused) return bad(e.message);
    if (e instanceof Stale) return stale("this shift type's other codes");
    throw e;
  }
}

export const GET = gated(handleGET);
export const PUT = gated(handlePUT);
