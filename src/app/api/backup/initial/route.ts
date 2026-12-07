import { NextResponse } from "next/server";
import { dirRoute, exclusiveRoute } from "@/lib/write-gate";
import { checkRateLimit } from "@/lib/rate-limit";
import { backupRoot, inFirstRun, restoreFirstRun } from "@/lib/backup/service";
import { ensureSetupCode, verifySetupCode, removeSetupCode } from "@/lib/backup/setup-code";
import { readUpload, refusal } from "../http";

// Card #314: first-run restore on an empty install. Public (nobody can sign in yet), so it
// needs the one-time setup code from the server, is rate-limited, and answers 404 as soon
// as the server is set up. Card #612 S3a (C1): a directory route (no schedule address). Card #753
// slice C: open while the directory has no login (the logins backup), or while the server's one
// ready schedule has no users, staff or assignments (its backup), wherever that schedule's data
// lives (src/lib/backup/service.ts inFirstRun). The setup code is the server's, in the backup root.

const NOT_FOUND = () => NextResponse.json({ error: "Not found" }, { status: 404 });

async function handleGET() {
  const open = await inFirstRun(async () => { await ensureSetupCode(backupRoot()); return true; });
  if (!open) return NextResponse.json({ available: false }, { status: 404 });
  return NextResponse.json({ available: true });
}

async function handlePOST(req: Request) {
  const res = await inFirstRun(async (target) => {
    const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
    const rl = checkRateLimit(`backup-initial:${ip}`);
    if (!rl.allowed) return NextResponse.json({ error: "Too many attempts — wait a minute" }, { status: 429 });
    // The code travels in a header so it is checked before a byte of the upload is read:
    // nobody without it can make this server buffer anything.
    const code = req.headers.get("x-setup-code");
    if (!code || !(await verifySetupCode(backupRoot(), code))) {
      await req.body?.cancel().catch(() => {}); // refusing anyway
      return NextResponse.json({ error: "That setup code isn't right" }, { status: 403 });
    }
    const up = await readUpload(req);
    if (up instanceof NextResponse) return up;
    try {
      // Card #612 S2a r1: the logins backup comes first; the setup code stays valid for the
      // schedule's backup, which follows it (it holds no sign-in details of its own).
      const { kind, counts, serverFile, made, filled } = await restoreFirstRun(up.bytes, up.passphrase, up.keyFile, target);
      // `done`: setup is finished (the page offers Sign in), or a schedule's backup comes next.
      if (kind === "directory") {
        // Card #753 slice C: with no empty schedule to fill, setup ends here (it is closed now a login exists).
        // Card #753 E1 (review r1): a server file always ends it (its schedules restore after sign-in).
        const done = !target || serverFile === true;
        if (done) await removeSetupCode(backupRoot());
        console.log(`[backup] first-run logins restore committed: ${counts.logins} logins`);
        // Card #753 E1; E2: a server file also made and filled every company and schedule.
        return NextResponse.json({ ok: true, kind, counts: serverFile ? { ...counts, made: made?.length ?? 0, filled: filled?.length ?? 0 } : counts, done, ...(serverFile ? { serverFile: true } : {}) });
      }
      await removeSetupCode(backupRoot());
      console.log(`[backup] first-run restore committed: ${Object.values(counts).reduce((a, b) => a + b, 0)} rows`);
      return NextResponse.json({ ok: true, kind, counts, done: true });
    } catch (e) {
      return refusal(e);
    }
  });
  if (!res) {
    await req.body?.cancel().catch(() => {});
    return NOT_FOUND();
  }
  return res;
}

// GET holds the directory gate shared; POST holds none (its restores take the restore fence).
export const GET = dirRoute(handleGET);
export const POST = exclusiveRoute(handlePOST);
