import { NextRequest, NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { mergeAccess } from "@/lib/merge-access";
import { bad } from "@/lib/merge-form";
import { decidePending, DECIDE_MAX, type Competitor, type Decision } from "@/lib/merge-decide";
import { syncRequestApprovalsAfterCommit, visibleRequestChanges } from "@/lib/request-sync";

// Card #648 slice 3: approve or reject file changes shown on the schedule (see
// src/lib/merge-decide.ts for every check). The page sends what it showed: each cell's revision
// and live version, the competing files' changes it showed, the warnings it showed, and a key for
// this decision, so a retry after a lost reply gets the same run. Request approvals are synced
// after the commit, as every assignment writer does.

const KEY = /^[A-Za-z0-9-]{1,64}$/;
const ID = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 64;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const BODY_MAX = 512 * 1024;

function decisionOf(v: unknown): Decision | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!ID(o.cellId) || !ID(o.revision)) return null;
  if (!(o.version === null || (typeof o.version === "string" && ISO.test(o.version)))) return null;
  const act = o.action;
  let action: Decision["action"];
  if (act === "approve" || act === "reject") action = act;
  else if (act && typeof act === "object" && Number.isInteger((act as { option?: unknown }).option) && (act as { option: number }).option >= 0 && (act as { option: number }).option < 20) action = { option: (act as { option: number }).option };
  else return null;
  return { cellId: o.cellId, revision: o.revision, action, version: o.version as string | null };
}
function competitorOf(v: unknown): Competitor | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!ID(o.importId) || !ID(o.cellId) || !ID(o.revision) || typeof o.proposalKey !== "string" || o.proposalKey.length > 2000) return null;
  return { importId: o.importId, cellId: o.cellId, revision: o.revision, proposalKey: o.proposalKey };
}

async function handlePOST(req: NextRequest) {
  const a = await mergeAccess();
  if (!a.ok) return a.response;
  const text = await req.text();
  if (text.length > BODY_MAX) return bad("Too many file changes at once.", 413);
  let body: Record<string, unknown>;
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { return bad("The request could not be read."); }
  if (!body || typeof body !== "object") return bad("The request could not be read.");
  if (!ID(body.importId)) return bad("Say which upload these file changes come from.");
  if (!Array.isArray(body.decisions) || body.decisions.length === 0 || body.decisions.length > DECIDE_MAX) return bad("Choose which file changes to approve or reject.");
  const decisions = body.decisions.map(decisionOf);
  if (decisions.some((d) => d === null)) return bad("A file change could not be read. Reload the schedule.");
  const competitors = body.competitors === undefined ? undefined : Array.isArray(body.competitors) && body.competitors.length <= DECIDE_MAX ? body.competitors.map(competitorOf) : [null];
  if (competitors?.some((c) => c === null)) return bad("The other files' changes could not be read. Reload the schedule.");
  const seen = body.seenWarnings ?? [];
  if (!Array.isArray(seen) || seen.length > DECIDE_MAX * 4 || !seen.every((x) => typeof x === "string" && x.length <= 600)) return bad("The warnings shown could not be read.");
  if (typeof body.applyKey !== "string" || !KEY.test(body.applyKey)) return bad("Reload the schedule and try again.");
  const conflictAck = body.conflictAck ?? [];
  if (!Array.isArray(conflictAck) || conflictAck.length > DECIDE_MAX || !conflictAck.every(ID)) return bad("The choices made could not be read. Reload the schedule.");

  const r = await decidePending({
    importId: body.importId, decisions: decisions as Decision[], competitors: competitors as Competitor[] | undefined, choiceAck: body.choiceAck === true,
    conflictAck: conflictAck as string[],
    seenWarnings: seen as string[], applyKey: body.applyKey, user: { id: a.userId, name: a.userName }, settings: a.settings,
  });
  if (!r.ok) {
    const { ok: _ok, status, ...rest } = r;
    void _ok;
    return NextResponse.json(rest, { status });
  }
  if (r.replay) return NextResponse.json({ replay: true, runId: r.runId, requestChanges: [] });
  const changes = r.cells.length ? await syncRequestApprovalsAfterCommit("merge", r.cells, a.userId) : [];
  return NextResponse.json({
    replay: false, runId: r.runId, cells: r.cells.length, approved: r.approved, rejected: r.rejected, alreadyMatched: r.alreadyMatched, closed: r.closed,
    requestChanges: visibleRequestChanges(changes, { permissions: a.permissions, staffId: a.staffId }),
  });
}

export const POST = gated(handlePOST);
