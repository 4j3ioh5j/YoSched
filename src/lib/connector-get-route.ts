/**
 * Card #1029 S3: what /api/connector/writes and /api/connector/confirm share: the key (getConnectorSession), its
 * Get scope, a per-key rate, and the audit row every refusal after the key check leaves.
 */
import { NextResponse } from "next/server";
import { getConnectorSession, type ConnectorSession } from "./connector-auth";
import { checkRateLimit } from "./rate-limit";
import { audit, sweepLists, GetRefused } from "./connector-get";

const HEADERS = { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" };
export const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: HEADERS });
export const GET_SCOPE_TEXT = "This key can only send. Make a key with Get in YoSched (Import/Export > Connect).";

export async function getSession(req: Request, kind: "get" | "confirm", now: Date): Promise<{ ok: true; s: ConnectorSession } | { ok: false; response: Response }> {
  const c = await getConnectorSession(req, now);
  if (!c.ok) return { ok: false, response: c.response };
  const s = c.value;
  if (s.scope !== "send-get") {
    await audit(s, kind, "send-only-key", null, 0, now);
    return { ok: false, response: json({ error: GET_SCOPE_TEXT }, 403) };
  }
  if (!checkRateLimit(`connector-${kind}:${s.keyId}`).allowed) {
    await audit(s, kind, "rate", null, 0, now);
    return { ok: false, response: json({ error: "Too many calls in a minute. Wait a minute and try again." }, 429) };
  }
  await sweepLists(now);
  return { ok: true, s };
}

/** A refusal after the key check: recorded, then answered. */
export async function refused(s: ConnectorSession, kind: "get" | "confirm", err: unknown, exportId: string | null, now: Date): Promise<Response> {
  if (!(err instanceof GetRefused)) throw err;
  await audit(s, kind, err.outcome, exportId, 0, now);
  return json({ error: err.message }, err.status);
}
