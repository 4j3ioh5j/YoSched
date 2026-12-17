import { NextResponse } from "next/server";
import { compare } from "bcryptjs";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { MERGE_DENIED, mayMerge, mergeSettingsFromRow, type MergeSettings } from "@/lib/merge-settings";
import { getLogin, recordFailedAttempt, clearFailedAttempts } from "@/lib/directory/logins";
import { getEpoch } from "@/lib/auth-epoch";
import { epochHash } from "@/lib/device-trust";
import { decrypt } from "@/lib/crypto";
import { checkRateLimit } from "@/lib/rate-limit";
import { logLogin } from "@/lib/login-log";
import { cleanKeyName, keyState, newConnectorKey, KEYS_PER_PERSON_MAX } from "@/lib/connector-key";
import { auditOf, SCOPE_GET, SCOPE_SEND } from "@/lib/connector-get";

// Card #1029 S1: a person's spreadsheet connector keys in THIS schedule (the address names it). A
// browser call with the sign-in cookie (never a key). Making a key asks for the password again (and a
// two-factor code when the login has it); the key is shown once, in this answer only.

const NO_STORE = { "Cache-Control": "no-store" };
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });
/** Revoked or expired keys of one's own are removed this long after they stopped working. */
const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const PASSWORD_MAX = 1024;

type Ctx = { userId: string; loginId: string; sv: number | undefined; ep: string | undefined; permissions: string[]; settings: MergeSettings };

/** The cookie session, allowed to use the connector in this schedule; else the answer to send. */
async function context(): Promise<{ ok: true; c: Ctx } | { ok: false; response: Response }> {
  const s = await getSession();
  if (s.error) return { ok: false, response: s.error };
  const settings = mergeSettingsFromRow(await prisma.mergeSettings.findUnique({ where: { id: "default" } }) as Record<string, unknown> | null);
  const permissions = s.permissions ?? [];
  if (!mayMerge(permissions, settings)) return { ok: false, response: json({ error: MERGE_DENIED }, 403) };
  if (!settings.connectorEnabled) return { ok: false, response: json({ error: "The spreadsheet connector is turned off in Settings › File import." }, 403) };
  return { ok: true, c: { userId: s.userId!, loginId: s.loginId!, sv: s.actor?.sv, ep: s.actor?.ep, permissions, settings } };
}

const mayManageAll = (c: Ctx) => c.permissions.includes("users:edit");

async function handleGET() {
  const g = await context();
  if (!g.ok) return g.response;
  const c = g.c;
  const all = mayManageAll(c);
  const now = new Date();
  const keys = await prisma.connectorKey.findMany({
    where: all ? {} : { userId: c.userId, loginId: c.loginId },
    orderBy: { createdAt: "desc" },
    include: { user: { select: { id: true, name: true, loginId: true, isActive: true } } },
  });
  const loginIds = [...new Set(keys.map((k) => k.loginId))];
  const logins = new Map((await Promise.all(loginIds.map((id) => getLogin(id)))).filter((l) => l).map((l) => [l!.id, l!]));
  const eh = epochHash(await getEpoch());
  return json({
    maxDays: c.settings.connectorKeyDays,
    // Card #1029 S3: a key that may also Get lasts at most this long; its reads and confirms (the person's own,
    // listed from the audit itself, so a key a restore deleted still shows them).
    maxGetDays: c.settings.connectorGetKeyDays,
    audit: await auditOf(c.userId, c.loginId),
    canManageAll: all,
    keys: keys.map((k) => ({
      id: k.id, name: k.name, createdAt: k.createdAt.toISOString(), expiresAt: k.expiresAt.toISOString(),
      lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
      state: keyState(k, k.user, logins.get(k.loginId) ?? null, eh, now),
      mine: k.userId === c.userId && k.loginId === c.loginId,
      scope: k.scope === SCOPE_GET ? SCOPE_GET : SCOPE_SEND,
      owner: k.user.name,
    })),
  });
}

async function handlePOST(req: Request) {
  const g = await context();
  if (!g.ok) return g.response;
  const c = g.c;
  let body: { name?: unknown; days?: unknown; password?: unknown; totpCode?: unknown; get?: unknown };
  try { body = await req.json(); } catch { return json({ error: "The request couldn't be read." }, 400); }
  const name = cleanKeyName(body.name);
  if (!name) return json({ error: "Give the key a name (up to 60 characters)." }, 400);
  const days = body.days;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > c.settings.connectorKeyDays) {
    return json({ error: `A key lasts 1 to ${c.settings.connectorKeyDays} days.` }, 400);
  }
  // Card #1029 S3: Get (reading the cells YoSched would write) only by an explicit choice, with its own shorter cap.
  if (body.get !== undefined && typeof body.get !== "boolean") return json({ error: "Choose whether the key may also Get." }, 400);
  const scope = body.get === true ? SCOPE_GET : SCOPE_SEND;
  if (scope === SCOPE_GET && days > c.settings.connectorGetKeyDays) {
    return json({ error: `A key that may also Get lasts 1 to ${c.settings.connectorGetKeyDays} days.` }, 400);
  }
  const password = body.password;
  if (typeof password !== "string" || !password || password.length > PASSWORD_MAX) return json({ error: "Enter your password." }, 400);

  if (!checkRateLimit(`connector-create:${c.loginId}`).allowed) return json({ error: "Too many tries. Wait a minute and try again." }, 429);
  const login = await getLogin(c.loginId);
  if (!login || !login.passwordHash) return json({ error: "Your sign-in has no password to check. Set one on your account page first." }, 400);
  if (login.lockedUntil && login.lockedUntil > new Date()) return json({ error: "Your sign-in is locked for a few minutes after failed tries." }, 423);
  if (!(await compare(password, login.passwordHash))) {
    await recordFailedAttempt(login.id);
    await logLogin({ email: login.email ?? "", loginId: login.id, success: false, reason: "connector_key_bad_password" });
    return json({ error: "That password is not right." }, 401);
  }
  if (login.totpEnabled && login.totpSecret) {
    const code = typeof body.totpCode === "string" ? body.totpCode.replace(/\s+/g, "") : "";
    if (!/^\d{6}$/.test(code)) return json({ error: "Enter the 6-digit code from your authenticator app.", needTotp: true }, 400);
    const { verifySync } = await import("otplib");
    if (!verifySync({ token: code, secret: decrypt(login.totpSecret) }).valid) {
      await recordFailedAttempt(login.id);
      await logLogin({ email: login.email ?? "", loginId: login.id, success: false, reason: "connector_key_bad_totp" });
      return json({ error: "That code is not right.", needTotp: true }, 401);
    }
  }
  // Only when there is a count to clear (its own condition): a directory write on every key made would queue parallel makes.
  if (login.failedAttempts > 0 || login.lockedUntil) await clearFailedAttempts(login.id);

  // The key carries this session's generation: re-read now, so a password change or "sign out
  // everywhere" since this session began refuses the key instead of binding it to the new one.
  const [fresh, epoch] = await Promise.all([getLogin(c.loginId), getEpoch()]);
  if (!fresh || c.sv === undefined || fresh.sessionVersion !== c.sv || c.ep !== epoch) {
    return json({ error: "Your sign-in has ended. Sign in again." }, 401);
  }

  const now = new Date();
  const made = newConnectorKey();
  const result = await prisma.$transaction(async (tx) => {
    // One person's keys are made one at a time (the cap holds under parallel requests).
    await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${c.userId} FOR UPDATE`;
    await tx.connectorKey.deleteMany({
      where: { userId: c.userId, OR: [{ revokedAt: { lt: new Date(now.getTime() - PRUNE_AFTER_MS) } }, { expiresAt: { lt: new Date(now.getTime() - PRUNE_AFTER_MS) } }] },
    });
    const active = await tx.connectorKey.count({ where: { userId: c.userId, loginId: c.loginId, revokedAt: null, expiresAt: { gt: now } } });
    if (active >= KEYS_PER_PERSON_MAX) return null;
    return tx.connectorKey.create({
      data: {
        id: made.id, userId: c.userId, loginId: c.loginId, name, secretHash: made.secretHash, scope,
        sv: c.sv!, epochHash: epochHash(epoch), createdAt: now, expiresAt: new Date(now.getTime() + days * 86_400_000),
      },
    });
  }, { timeout: 15_000, maxWait: 15_000 });
  if (!result) return json({ error: `You already have ${KEYS_PER_PERSON_MAX} keys. Revoke one first.` }, 409);
  await logLogin({ email: login.email ?? "", loginId: login.id, success: true, reason: "connector_key_created" }).catch(() => {}); // advisory log: the key is made either way
  return json({ id: result.id, name: result.name, expiresAt: result.expiresAt.toISOString(), scope: result.scope, token: made.token }, 201);
}

async function handleDELETE(req: Request) {
  const g = await context();
  if (!g.ok) return g.response;
  const c = g.c;
  const id = new URL(req.url).searchParams.get("id");
  if (!id || !/^[0-9a-f]{24}$/.test(id)) return json({ error: "Which key?" }, 400);
  const n = await prisma.connectorKey.updateMany({
    where: { id, revokedAt: null, ...(mayManageAll(c) ? {} : { userId: c.userId, loginId: c.loginId }) },
    data: { revokedAt: new Date() },
  });
  if (n.count === 0) return json({ error: "That key is not in the list (it may already be revoked)." }, 404);
  return json({ ok: true });
}

export const GET = gated(handleGET);
export const POST = gated(handlePOST);
export const DELETE = gated(handleDELETE);
