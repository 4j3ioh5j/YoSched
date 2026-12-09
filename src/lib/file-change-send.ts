/**
 * Card #648 slices 3-4: send file-change decisions, one request per batch (one upload, at most
 * DECIDE_MAX decisions), each with its own key. Shared by the Approve / Reject buttons and keys and
 * by the conflict panel. The request carries what the page showed: each cell's version, and the
 * panel's choices (conflictAck, choiceAck, competitors). Unseen rule warnings are confirmed once
 * and sent back as seen, with the same key. A refusal because the page is out of date (cells
 * decided, the schedule changed, another file's changes, a new conflict) asks for a fresh read.
 * Any other 404 or 409 (an upload replaced or forgotten, a blocking warning) asks for one too
 * (review #3850). `alive` says whether the operation still stands (its panel open, the page there,
 * not Live); it is checked before every prompt and every send, so a closed panel neither asks nor
 * sends more. The fetch and the confirm are passed in, so the loop is tested without a browser.
 */
import { warningText, type FileBatch } from "./file-change-decide";

export type SendDeps = {
  post: (body: unknown) => Promise<{ ok: boolean; status: number; json: unknown } | null>;
  /** Card #841: YoSched's own dialog answers later; a plain boolean still works. */
  confirm: (text: string) => boolean | Promise<boolean>;
  key: () => string;
};
export type SendResult = {
  total: { approved: number; rejected: number; alreadyMatched: number };
  /** Cells were written (the page must reload, as after a merge). */
  wrote: boolean;
  /** What stopped the decisions, in plain words; null when all were sent. */
  problem: string | null;
  /** The page's marks are out of date: read them again. */
  stale: boolean;
  /** The operation ended (panel closed, page gone, Live) before everything was sent. */
  stopped: boolean;
};

export async function sendFileBatches(batches: readonly FileBatch[], deps: SendDeps, alive: () => boolean = () => true): Promise<SendResult> {
  const total = { approved: 0, rejected: 0, alreadyMatched: 0 };
  let wrote = false;
  let stale = false;
  let problem: string | null = null;
  let stopped = false;
  batches: for (const b of batches) {
    const applyKey = deps.key();
    let seenWarnings: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!alive()) { stopped = true; break batches; }
      const body: Record<string, unknown> = { importId: b.importId, decisions: b.decisions, seenWarnings, applyKey };
      if (b.conflictAck?.length) body.conflictAck = b.conflictAck;
      if (b.choiceAck) { body.choiceAck = true; body.competitors = b.competitors ?? []; }
      const r = await deps.post(body).catch(() => null);
      const j = (r?.json ?? null) as Record<string, unknown> | null;
      if (r?.ok) {
        total.approved += Number(j?.approved ?? 0); total.rejected += Number(j?.rejected ?? 0); total.alreadyMatched += Number(j?.alreadyMatched ?? 0);
        if (Number(j?.cells ?? 0) > 0 || j?.replay) wrote = true;
        continue batches;
      }
      if (r?.status === 409 && Array.isArray(j?.unseen) && attempt === 0) {
        if (!alive()) { stopped = true; break batches; }
        const list = [...new Set((j.unseen as string[]).map(warningText))].join("\n");
        const yes = await Promise.resolve(deps.confirm(`Approving these file changes breaks scheduling rules:\n\n${list}\n\nApprove anyway?`)).catch(() => false);
        if (!yes) { problem = "Nothing approved."; break batches; }
        seenWarnings = j.unseen as string[];
        continue;
      }
      if (r?.status === 409 || r?.status === 404) stale = true;
      problem = typeof j?.error === "string" ? j.error : "The file changes could not be decided. Try again.";
      break batches;
    }
  }
  return { total, wrote, problem, stale, stopped };
}
