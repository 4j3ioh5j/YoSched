/**
 * Card #1029 S1: who a spreadsheet connector request is. The ONLY way into /api/connector/*: a
 * connector key in `Authorization: Bearer`, never the browser's sign-in cookie (so no other site can
 * make a signed-in browser call these routes). Every check getSession makes is made against the key
 * (keyRefusal in connector-key.ts), with the users row and login read now, permissions live.
 *
 * Must run inside the schedule the address names (the route is gated()): the key is looked up in
 * THAT schedule's table, so a key made in another schedule, or an address that now names another
 * schedule, is unknown here (401).
 */
import { NextResponse } from "next/server";
import { prisma } from "./prisma";
import { getLogin } from "./directory/logins";
import { getEpoch } from "./auth-epoch";
import { epochHash } from "./device-trust";
import { isTotpRequired } from "./auth-guard";
import { effectivePermissions } from "./permissions";
import { mayMerge, mergeSettingsFromRow, type MergeSettings } from "./merge-settings";
import { checkRateLimit } from "./rate-limit";
import { logLogin } from "./login-log";
import { keyRefusal, parseBearer, POLICY_REFUSALS, refusalText, type Refusal } from "./connector-key";

export type ConnectorSession = {
  keyId: string; keyName: string; keyExpires: Date;
  /** Card #1029 S3: "send" (every older key) or "send-get". Anything else is read as "send" (fails closed). */
  scope: "send" | "send-get";
  userId: string; loginId: string; userName: string; permissions: string[]; staffId: string | null; settings: MergeSettings;
};

const LAST_USED_EVERY_MS = 60_000;

function refuse(r: Refusal | "malformed" | "unknown"): { ok: false; response: Response } {
  const status = r !== "malformed" && r !== "unknown" && POLICY_REFUSALS.has(r) ? 403 : 401;
  return { ok: false, response: NextResponse.json({ error: refusalText(r) }, { status, headers: { "Cache-Control": "no-store" } }) };
}

export async function getConnectorSession(req: Request, now: Date = new Date()): Promise<{ ok: true; value: ConnectorSession } | { ok: false; response: Response }> {
  const parsed = parseBearer(req.headers.get("authorization"));
  if (!parsed) return refuse("malformed");
  const key = await prisma.connectorKey.findUnique({ where: { id: parsed.id } });
  if (!key) return refuse("unknown");
  const user = await prisma.user.findUnique({
    where: { id: key.userId },
    select: { id: true, loginId: true, isActive: true, name: true, staffId: true, group: { select: { permissions: true } } },
  });
  const [login, epoch, requireTotp, settingsRow] = await Promise.all([
    getLogin(key.loginId), getEpoch(), isTotpRequired(), prisma.mergeSettings.findUnique({ where: { id: "default" } }),
  ]);
  const settings = mergeSettingsFromRow(settingsRow as Record<string, unknown> | null);
  const permissions = user ? effectivePermissions(user.group) : [];
  const why = keyRefusal({
    secret: parsed.secret, key, user, login, epochHash: epochHash(epoch), requireTotp,
    connectorEnabled: settings.connectorEnabled, mayMerge: mayMerge(permissions, settings), now,
  });
  if (why) {
    // Counted where a login is known, at most 10 a minute per key (a flood writes no more); never the secret.
    if (why !== "secret" && login && checkRateLimit(`connector-log:${key.id}`).allowed) {
      await logLogin({ email: login.email ?? "", loginId: login.id, success: false, reason: `connector_key_${why}` }).catch(() => {}); // the log is advisory: a failed write never changes the answer
    }
    return refuse(why);
  }
  // Bounded writes: last used at most once a minute per key.
  await prisma.connectorKey.updateMany({
    where: { id: key.id, OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: new Date(now.getTime() - LAST_USED_EVERY_MS) } }] },
    data: { lastUsedAt: now },
  });
  return {
    ok: true,
    value: {
      keyId: key.id, keyName: key.name, keyExpires: key.expiresAt, scope: key.scope === "send-get" ? "send-get" : "send",
      userId: user!.id, loginId: key.loginId, userName: (user!.name || login!.name || login!.email || "A user").slice(0, 120),
      permissions, staffId: user!.staffId ?? null, settings,
    },
  };
}
