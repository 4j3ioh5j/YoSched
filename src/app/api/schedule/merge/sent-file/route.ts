import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { mayMerge, mergeSettingsFromRow } from "@/lib/merge-settings";
import { findOwnSentFile, sweepSentFiles, XLSX_TYPE } from "@/lib/connector-file";

// Card #1029 S2: the workbook the signed-in person last sent from their spreadsheet, for their Merge with
// a file dialog. The sign-in cookie only (a connector key is never accepted here: the middleware admits a
// cookie-less call only under /api/connector/). Only the person's own file, only to the login that sent it
// (review #7364), only within its hours and while its key is not revoked; no one else's, admins included.
// The connector turned off hides it (it is not deleted, but it still expires).
// ?meta=1 → { none: true } or { name, size, sha256, sentAt, expiresAt }; otherwise the bytes.

const NO_STORE = { "Cache-Control": "no-store" };
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

async function handleGET(req: Request) {
  const s = await getSession();
  if (s.error) return s.error;
  const settings = mergeSettingsFromRow(await prisma.mergeSettings.findUnique({ where: { id: "default" } }) as Record<string, unknown> | null);
  if (!mayMerge(s.permissions ?? [], settings)) return json({ error: "You don't have permission to merge the schedule with a file." }, 403);
  const meta = new URL(req.url).searchParams.get("meta") === "1";
  const now = new Date();
  await sweepSentFiles(settings.connectorFileHours, now);
  const none = () => (meta ? json({ none: true }) : json({ error: "Nothing sent from your spreadsheet is waiting (it may have expired). Send it again." }, 404));
  if (!settings.connectorEnabled || !s.userId || !s.loginId) return none();
  const f = await findOwnSentFile({ userId: s.userId, loginId: s.loginId }, settings.connectorFileHours, now, !meta);
  if (!f) return none();
  if (meta) {
    return json({ name: f.name, size: f.size, sha256: f.sha256, sentAt: f.sentAt.toISOString(), expiresAt: f.expiresAt.toISOString() });
  }
  return new Response(f.bytes as Uint8Array<ArrayBuffer>, {
    headers: {
      ...NO_STORE,
      "Content-Type": XLSX_TYPE,
      "Content-Length": String(f.size),
      "Content-Disposition": `attachment; filename="workbook.xlsx"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      "X-YoSched-File-Name": encodeURIComponent(f.name),
      "X-YoSched-Sha256": f.sha256,
      "X-YoSched-Sent-At": f.sentAt.toISOString(),
    },
  });
}

export const GET = gated(handleGET);
