import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { bad, readBody, stale } from "@/lib/merge-store";
import { PairingRefused, PairingStale, actorName, listPairings, pairingText, setPairing } from "@/lib/merge-pairing";
import { mayMerge, mergeSettingsFromRow } from "@/lib/merge-settings";
import { listFileColumns } from "@/lib/merge-file-columns-list";

// Card #993 P3b: remember ONE pairing from "Merge with a file" ("PREOP" is PRE, "Dr Baker" is AB),
// or move it, or forget it (to: null), in one step. P3c: or remember it as "Don't import" (to:
// "!skip"). The page names how the text is remembered now (`expect`: an id, "!skip", or null for not
// at all); anything else is refused (409), never overwritten. See src/lib/merge-pairing.ts.

const idOrNull = (v: unknown): v is string | null => v === null || (typeof v === "string" && v !== "");

async function handlePUT(req: NextRequest) {
  const s = await getSession("settings:edit");
  if (s.error) return s.error;
  const body = await readBody(req);
  if (!body || (body.kind !== "code" && body.kind !== "name")) return bad("Say whether this is a code or a name.");
  const kind = body.kind;
  const text = pairingText(body.text);
  if (!text) return bad(kind === "code" ? "Send the code to remember." : "Send the name to remember.");
  if (!idOrNull(body.to)) return bad(kind === "code" ? "Choose a shift type." : "Choose a person.");
  if (!("expect" in body) || !idOrNull(body.expect)) return bad("Reload the page and try again (the page did not say what it loaded).");
  const to = body.to;
  try {
    await prisma.$transaction(
      (tx) => setPairing(tx, { kind, text, to, expect: body.expect as string | null, actor: { id: String(s.userId ?? ""), name: actorName(s.session) } }),
      { timeout: 15_000, maxWait: 15_000 },
    );
    return NextResponse.json({ kind, text, to });
  } catch (e) {
    if (e instanceof PairingRefused) return bad(e.message);
    if (e instanceof PairingStale) return stale(kind === "code" ? "what this code is remembered as" : "who this name is remembered for");
    throw e;
  }
}

/** Card #993 P3c-2: the Pairings list. Settings viewers may read it, and so may people who may merge
 *  (they must see why a code is read as it is); only settings:edit may change it (mayEdit). */
async function handleGET() {
  const s = await getSession();
  if (s.error) return s.error;
  const permissions = s.permissions ?? [];
  if (!permissions.includes("settings:view")) {
    const settings = mergeSettingsFromRow(await prisma.mergeSettings.findUnique({ where: { id: "default" } }) as Record<string, unknown> | null);
    if (!mayMerge(permissions, settings)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  // Card #1018 L3b: and every file's remembered columns, read at the same moment (an older page ignores them).
  const list = await prisma.$transaction(async (tx) => ({ ...(await listPairings(tx)), files: await listFileColumns(tx) }), { isolationLevel: "RepeatableRead", timeout: 15_000, maxWait: 15_000 });
  return NextResponse.json({ mayEdit: permissions.includes("settings:edit"), ...list });
}

export const GET = gated(handleGET);
export const PUT = gated(handlePUT);
