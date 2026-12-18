import { gated } from "@/lib/write-gate";
import { confirmableList, confirmBindingHook, audit } from "@/lib/connector-get";
import { confirmExport } from "@/lib/merge-confirm";
import { getSession, json, refused } from "@/lib/connector-get-route";

// Card #1029 S3: after the macro wrote the prepared cells, set the stamp and PROVED the save, it marks the export
// as saved: the exact export this person prepared and their spreadsheet read (never any other export id), through
// the same confirmation as Mark as saved with the stamp's rule (claim once, day locks, an undoable run). Refused,
// the workbook keeps its cells and stamp, and the next Send + import marks it as saved by its stamp.

const BODY_MAX = 1024;

async function handlePOST(req: Request) {
  const now = new Date();
  const g = await getSession(req, "confirm", now);
  if (!g.ok) return g.response;
  const s = g.s;
  const text = await req.text().catch(() => "");
  let exportId: string | null = null;
  try {
    const b = text.length <= BODY_MAX ? JSON.parse(text) : null;
    if (b && typeof b.exportId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(b.exportId)) exportId = b.exportId;
  } catch { /* not JSON: refused below */ }
  if (!exportId) {
    await audit(s, "confirm", "bad-request", null, 0, now);
    return json({ error: "The spreadsheet sent no export to confirm." }, 400);
  }
  let r: Awaited<ReturnType<typeof confirmExport>>;
  try {
    await confirmableList(s, exportId, now);
    // Review #7470: the binding is checked again under the locks, and the list's forget and the "ok" audit row
    // commit in the confirm's own transaction (confirmBindingHook).
    r = await confirmExport(exportId, { id: s.userId, name: s.userName }, { auto: true, bind: confirmBindingHook(s, exportId, now) });
  } catch (err) {
    return refused(s, "confirm", err, exportId, now);
  }
  if (!r.ok) {
    await audit(s, "confirm", `refused-${r.status}`, exportId, 0, now);
    return json({ error: r.error }, r.status);
  }
  return json({ ok: true, agreed: r.agreed, skipped: r.skipped.length });
}

export const POST = gated(handlePOST);
