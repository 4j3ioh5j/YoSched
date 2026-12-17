import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { bad, readBody } from "@/lib/merge-store";
import { PairingRefusedAt, PairingsStale, actorName, parsePairingChanges } from "@/lib/merge-pairing";
import { ColumnsStale, parseColumnRemovals, saveColumnsAndPairings } from "@/lib/merge-file-columns-list";

// Card #1018 L3b: the Pairings dialog's Save when it removes remembered file columns (with its Shifts and
// Staff changes, if any), all or none. A new path on purpose: a page newer than the server gets a 404 and
// saves nothing (POST /pairings would ignore the columns and answer OK). A column row gone or changed
// since the page loaded it → 409 naming every such row (stale: [{ kind: "column", id }]); the pairing
// changes answer as POST /pairings does (409 stale rows, 400 refused). See merge-file-columns-list.ts.

async function handlePOST(req: NextRequest) {
  const s = await getSession("settings:edit");
  if (s.error) return s.error;
  const body = await readBody(req);
  const cols = parseColumnRemovals(body?.columns);
  if (!cols.ok) return bad(cols.error);
  const rawChanges = body?.changes ?? [];
  if (!Array.isArray(rawChanges)) return bad("Send a list of changes.");
  const parsed = rawChanges.length ? parsePairingChanges({ changes: rawChanges }) : { ok: true as const, changes: [] };
  if (!parsed.ok) return bad(parsed.error);
  try {
    const saved = await prisma.$transaction(
      (tx) => saveColumnsAndPairings(tx, cols.columns, parsed.changes, { id: String(s.userId ?? ""), name: actorName(s.session) }),
      { timeout: 30_000, maxWait: 30_000 },
    );
    return NextResponse.json({ saved: saved.pairings, removedColumns: saved.columns });
  } catch (e) {
    if (e instanceof ColumnsStale) {
      return NextResponse.json({
        error: "Someone else changed or removed the marked columns after this list loaded them. Nothing was saved: check them and save again.",
        stale: e.ids.map((id) => ({ kind: "column", id })),
      }, { status: 409 });
    }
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
