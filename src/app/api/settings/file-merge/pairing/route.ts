import { NextRequest, NextResponse } from "next/server";
import { advisoryXactLock } from "@/lib/advisory-lock";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { normalizeHeader } from "@/lib/merge-file-match";
import { parseAliases, parseCodeAliases } from "@/lib/merge-layouts";
import { MERGE_ALIAS_LOCK_KEY, MERGE_CODE_ALIAS_LOCK_KEY, bad, readBody, stale } from "@/lib/merge-store";
import { codeAliasContext, nameAliasContext } from "@/lib/merge-alias-context";

// Card #993 P3b: remember ONE pairing from "Merge with a file" ("PREOP" is PRE, "Dr Baker" is AB),
// or move it, or forget it (to: null), in one step. The page names who the text is remembered for
// now (`expect`, null for no one); anything else is refused (409), never overwritten. Same lock and
// the same checks as the Settings list of that kind (other codes / other names), inside the lock.

class Refused extends Error {}
class Stale extends Error {}

const idOrNull = (v: unknown): v is string | null => v === null || (typeof v === "string" && v !== "");

async function handlePUT(req: NextRequest) {
  const { error } = await getSession("settings:edit");
  if (error) return error;
  const body = await readBody(req);
  if (!body || (body.kind !== "code" && body.kind !== "name")) return bad("Say whether this is a code or a name.");
  const kind = body.kind;
  const text = typeof body.text === "string" ? body.text.trim().replace(/\s+/g, " ") : "";
  if (!text) return bad(kind === "code" ? "Send the code to remember." : "Send the name to remember.");
  if (!idOrNull(body.to)) return bad(kind === "code" ? "Choose a shift type." : "Choose a person.");
  if (!("expect" in body) || !idOrNull(body.expect)) return bad("Reload the page and try again (the page did not say what it loaded).");
  const to = body.to;
  const expect = body.expect;
  const key = normalizeHeader(text);
  try {
    await prisma.$transaction(async (tx) => {
      if (kind === "code") {
        await advisoryXactLock(tx, MERGE_CODE_ALIAS_LOCK_KEY);
        const { types, existing } = await codeAliasContext(tx); // a deleted shift type's codes are free again
        const owner = existing.find((a) => a.normalized === key)?.shiftTypeId ?? null;
        if (owner !== expect) throw new Stale();
        if (owner === to) return;
        const rest = existing.filter((a) => a.normalized !== key);
        if (to !== null) {
          const withAliases = types.map((t) => ({ ...t, aliases: rest.filter((a) => a.shiftTypeId === t.id).map((a) => a.alias) }));
          const mine = withAliases.find((t) => t.id === to)?.aliases ?? [];
          const parsed = parseCodeAliases(to, [...mine, text], withAliases);
          if (!parsed.ok) throw new Refused(parsed.error);
        }
        await tx.mergeCodeAlias.deleteMany({ where: { normalized: key } });
        if (to !== null) await tx.mergeCodeAlias.create({ data: { shiftTypeId: to, alias: text, normalized: key } });
      } else {
        await advisoryXactLock(tx, MERGE_ALIAS_LOCK_KEY);
        const { staff, existing, headers } = await nameAliasContext(tx);
        const live = new Set(staff.map((s) => s.id));
        const owners = [...new Set(existing.filter((a) => a.normalized === key && live.has(a.staffId)).map((a) => a.staffId))];
        if (owners.length > 1) throw new Refused(`"${text}" is remembered for more than one person. Fix it in Settings › File merge.`);
        const owner = owners[0] ?? null;
        if (owner !== expect) throw new Stale();
        if (owner === to) return;
        const rest = existing.filter((a) => a.normalized !== key);
        if (to !== null) {
          const people = staff.map((s) => ({ ...s, aliases: rest.filter((a) => a.staffId === s.id).map((a) => a.alias) }));
          const mine = people.find((p) => p.id === to)?.aliases ?? [];
          const parsed = parseAliases(to, [...mine, text], people, headers);
          if (!parsed.ok) throw new Refused(parsed.error);
        }
        // Also drops the text from someone no longer on the staff list: it was not theirs to keep.
        await tx.mergeStaffAlias.deleteMany({ where: { normalized: key } });
        if (to !== null) await tx.mergeStaffAlias.create({ data: { staffId: to, alias: text, normalized: key } });
      }
    }, { timeout: 15_000, maxWait: 15_000 });
    return NextResponse.json({ kind, text, to });
  } catch (e) {
    if (e instanceof Refused) return bad(e.message);
    if (e instanceof Stale) return stale(kind === "code" ? "what this code is remembered as" : "who this name is remembered for");
    throw e;
  }
}

export const PUT = gated(handlePUT);
