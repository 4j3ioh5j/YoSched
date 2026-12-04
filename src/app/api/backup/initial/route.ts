import { NextResponse } from "next/server";
import { dirRoute, exclusiveRoute } from "@/lib/write-gate";
import { checkRateLimit } from "@/lib/rate-limit";
import { backupDir, inFirstRunSchedule, restoreFirstRun } from "@/lib/backup/service";
import { ensureSetupCode, verifySetupCode, removeSetupCode } from "@/lib/backup/setup-code";
import { readUpload, refusal } from "../http";

// Card #314: first-run restore on an empty install. Public (nobody can sign in yet), so it
// needs the one-time setup code from the server, is rate-limited, and answers 404 as soon
// as the server is set up. Card #612 S3a (C1): a directory route (no schedule address); it
// fills the FIRST schedule, and is open only while that is the server's one ready schedule
// and it has no users, staff or assignments (src/lib/backup/service.ts inFirstRunSchedule).

const NOT_FOUND = () => NextResponse.json({ error: "Not found" }, { status: 404 });

async function handleGET() {
  const open = await inFirstRunSchedule(async () => { await ensureSetupCode(await backupDir()); return true; });
  if (!open) return NextResponse.json({ available: false }, { status: 404 });
  return NextResponse.json({ available: true });
}

async function handlePOST(req: Request) {
  const res = await inFirstRunSchedule(async () => {
    const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
    const rl = checkRateLimit(`backup-initial:${ip}`);
    if (!rl.allowed) return NextResponse.json({ error: "Too many attempts — wait a minute" }, { status: 429 });
    // The code travels in a header so it is checked before a byte of the upload is read:
    // nobody without it can make this server buffer anything.
    const code = req.headers.get("x-setup-code");
    if (!code || !(await verifySetupCode(await backupDir(), code))) {
      await req.body?.cancel().catch(() => {}); // refusing anyway
      return NextResponse.json({ error: "That setup code isn't right" }, { status: 403 });
    }
    const up = await readUpload(req);
    if (up instanceof NextResponse) return up;
    try {
      // Card #612 S2a r1: the logins backup comes first; the setup code stays valid for the
      // schedule's backup, which follows it (it holds no sign-in details of its own).
      const { kind, counts } = await restoreFirstRun(up.bytes, up.passphrase, up.keyFile);
      if (kind === "directory") {
        console.log(`[backup] first-run logins restore committed: ${counts.logins} logins`);
        return NextResponse.json({ ok: true, kind, counts });
      }
      await removeSetupCode(await backupDir());
      console.log(`[backup] first-run restore committed: ${Object.values(counts).reduce((a, b) => a + b, 0)} rows`);
      return NextResponse.json({ ok: true, kind, counts });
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
