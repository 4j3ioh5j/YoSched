import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { bad, readBody } from "@/lib/merge-store";
import { PairingRefusedAt, PairingsStale, actorName, parsePairingChanges, setPairings } from "@/lib/merge-pairing";

// Card #1020 (Pairings Save/Cancel, mockup M1c rev 2): the Pairings dialog's Save sends every change at
// once, and the server takes all of them or none. A row someone else changed after the page loaded it
// → 409 naming every such row; a change the rules refuse → 400 naming that row; nothing is saved
// either way. A new path on purpose: a page newer than the server gets a 404 and saves nothing. The
// one-pairing PUT /pairing stays for the Merge dialog and for older pages. See src/lib/merge-pairing.ts.

async function handlePOST(req: NextRequest) {
  const s = await getSession("settings:edit");
  if (s.error) return s.error;
  const parsed = parsePairingChanges(await readBody(req));
  if (!parsed.ok) return bad(parsed.error);
  try {
    const saved = await prisma.$transaction(
      (tx) => setPairings(tx, parsed.changes, { id: String(s.userId ?? ""), name: actorName(s.session) }),
      { timeout: 30_000, maxWait: 30_000 },
    );
    return NextResponse.json({ saved });
  } catch (e) {
    if (e instanceof PairingsStale) {
      return NextResponse.json({
        error: "Someone else changed the marked pairings after this list loaded them. Nothing was saved: check them and save again.",
        stale: e.rows,
      }, { status: 409 });
    }
    if (e instanceof PairingRefusedAt) return NextResponse.json({ error: e.message, refused: e.row }, { status: 400 });
    throw e;
  }
}

export const POST = gated(handlePOST);
