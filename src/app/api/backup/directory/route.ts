import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { createDirectoryBackup } from "@/lib/backup/service";
import { MIN_PASSPHRASE } from "@/lib/backup/format";
import { refusal } from "../http";

// Card #612 S2a r1: download the logins backup (every login's sign-in details and who is a server
// administrator), encrypted with the passphrase given. Server administrators only (decision #87).
async function handlePOST(req: Request) {
  const { error, isServerAdmin } = await getDirectorySession();
  if (error) return error;
  if (!isServerAdmin) return NextResponse.json({ error: "Only a server administrator can download the logins backup" }, { status: 403 });
  const body = (await req.json().catch(() => null)) as { passphrase?: unknown } | null;
  const passphrase = typeof body?.passphrase === "string" ? body.passphrase : "";
  if (passphrase.length < MIN_PASSPHRASE) return NextResponse.json({ error: `The passphrase must be at least ${MIN_PASSPHRASE} characters` }, { status: 400 });
  try {
    const { bytes, createdAt } = await createDirectoryBackup(passphrase);
    const stamp = createdAt.toISOString().slice(0, 16).replace(/[:T]/g, "-");
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="yosched-logins-${stamp}.yosched-backup"`,
        "cache-control": "no-store",
      },
    });
  } catch (e) {
    return refusal(e);
  }
}

export const POST = dirRoute(handlePOST);
