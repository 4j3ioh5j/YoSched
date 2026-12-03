import { NextRequest, NextResponse } from "next/server";
import { advisoryXactLock } from "@/lib/advisory-lock";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { normalizeHeader } from "@/lib/merge-file-match";
import { parseCodeAliases } from "@/lib/merge-layouts";
import { MERGE_CODE_ALIAS_LOCK_KEY, bad, readBody, stale } from "@/lib/merge-store";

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
  const { error } = await getSession("settings:edit");
  if (error) return error;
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
      const types = await tx.shiftType.findMany({ select: { id: true, code: true } });
      // Release the other codes of shift types that no longer exist.
      await tx.mergeCodeAlias.deleteMany({ where: { shiftTypeId: { notIn: types.map((t) => t.id) } } });
      const existing = await tx.mergeCodeAlias.findMany({ select: { shiftTypeId: true, alias: true } });
      const now = existing.filter((a) => a.shiftTypeId === shiftTypeId).map((a) => a.alias).sort();
      if (JSON.stringify(now) !== JSON.stringify([...(atLoad as string[])].sort())) throw new Stale();
      const withAliases = types.map((t) => ({ ...t, aliases: existing.filter((a) => a.shiftTypeId === t.id).map((a) => a.alias) }));
      const parsed = parseCodeAliases(shiftTypeId, aliases, withAliases);
      if (!parsed.ok) throw new Refused(parsed.error);
      await tx.mergeCodeAlias.deleteMany({ where: { shiftTypeId } });
      if (parsed.value.length) {
        await tx.mergeCodeAlias.createMany({ data: parsed.value.map((alias) => ({ shiftTypeId, alias, normalized: normalizeHeader(alias) })) });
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
