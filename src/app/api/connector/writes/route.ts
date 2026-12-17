import { gated } from "@/lib/write-gate";
import { findOwnSentFile } from "@/lib/connector-file";
import { readList } from "@/lib/connector-get";
import { encodeList } from "@/lib/connector-writes";
import { getSession, refused } from "@/lib/connector-get-route";

// Card #1029 S3: the macro's "Get from YoSched" reads the person's prepared list. A connector key with the Get
// scope only (never the sign-in cookie). Served only to the login that prepared it, before it expires, while its
// export is unconfirmed and stamped and the person's sent workbook is still the one it was prepared from. Every
// call after the key check is recorded (connector_audit), the read itself in the same transaction as serving it.

async function handleGET(req: Request) {
  const now = new Date();
  const g = await getSession(req, "get", now);
  if (!g.ok) return g.response;
  const s = g.s;
  const sent = await findOwnSentFile({ userId: s.userId, loginId: s.loginId }, s.settings.connectorFileHours, now, false);
  let list;
  try {
    list = await readList(s, sent?.sha256 ?? null, now);
  } catch (err) {
    return refused(s, "get", err, null, now);
  }
  const text = encodeList({ exportId: list.exportId, sentSha256: list.sentSha256, stamp: list.stamp, fileName: list.fileName }, list.rows);
  return new Response(text, { status: 200, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } });
}

export const GET = gated(handleGET);
