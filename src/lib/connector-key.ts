/**
 * Card #1029 S1: spreadsheet connector keys, the parts with no database. A key is shown ONCE as
 * `ysk_<id>_<secret>`: id = 24 hex characters (the row's id), secret = 43 base64url characters
 * (32 random bytes). Only sha256(secret) is stored; it is compared in constant time.
 *
 * keyRefusal() is the whole validity rule, in one pure function the route's database reads feed:
 * every check getSession makes for a browser session, made against the key, plus the key's own
 * (revoked, expired) and the issuing login (review #7354: a users row can be relinked to another
 * login, so the row's CURRENT login must be the one that made the key).
 */
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { MERGE_DENIED } from "./merge-denied";

export const KEY_PREFIX = "ysk_";
const TOKEN_RE = /^ysk_([0-9a-f]{24})_([A-Za-z0-9_-]{43})$/;
/** A Bearer header longer than this is not a key (read no further). */
export const AUTH_HEADER_MAX = 200;
/** Active keys one person may hold in one schedule. */
export const KEYS_PER_PERSON_MAX = 10;
export const KEY_NAME_MAX = 60;

export type NewKey = { id: string; secret: string; token: string; secretHash: string };

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

export function newConnectorKey(): NewKey {
  const id = randomBytes(12).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  return { id, secret, token: `${KEY_PREFIX}${id}_${secret}`, secretHash: hashSecret(secret) };
}

/** The key in an `Authorization: Bearer ysk_…` header, or null (absent, too long, malformed). */
export function parseBearer(header: string | null | undefined): { id: string; secret: string } | null {
  if (typeof header !== "string" || header.length > AUTH_HEADER_MAX) return null;
  const m = /^Bearer ([^\s]+)$/.exec(header.trim());
  if (!m) return null;
  const t = TOKEN_RE.exec(m[1]);
  return t ? { id: t[1], secret: t[2] } : null;
}

export { hasBearer } from "./connector-bearer";

export function secretMatches(secret: string, storedHash: string): boolean {
  const a = Buffer.from(hashSecret(secret), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === 32 && b.length === 32 && timingSafeEqual(a, b);
}

export type KeyRow = { userId: string; loginId: string; secretHash: string; sv: number; epochHash: string; expiresAt: Date; revokedAt: Date | null };
export type KeyUser = { id: string; loginId: string | null; isActive: boolean } | null;
export type KeyLogin = { id: string; sessionVersion: number; mustChangePassword: boolean; totpEnabled: boolean } | null;

/** Why a key is refused (null: it is valid). "credential" reasons answer 401, the policy ones 403. */
export type Refusal =
  | "secret" | "revoked" | "expired" | "user-gone" | "user-inactive" | "relinked" | "login-gone"
  | "session-version" | "epoch" | "must-change-password" | "totp-setup" | "connector-off" | "no-permission";
export const POLICY_REFUSALS: ReadonlySet<Refusal> = new Set(["connector-off", "no-permission", "must-change-password", "totp-setup"]);

export function keyRefusal(a: {
  secret: string; key: KeyRow; user: KeyUser; login: KeyLogin; epochHash: string; requireTotp: boolean;
  connectorEnabled: boolean; mayMerge: boolean; now: Date;
}): Refusal | null {
  if (!secretMatches(a.secret, a.key.secretHash)) return "secret";
  if (a.key.revokedAt) return "revoked";
  if (a.key.expiresAt.getTime() <= a.now.getTime()) return "expired";
  if (!a.user) return "user-gone";
  if (a.user.loginId !== a.key.loginId) return "relinked";
  if (!a.user.isActive) return "user-inactive";
  if (!a.login || a.login.id !== a.key.loginId) return "login-gone";
  if (a.login.sessionVersion !== a.key.sv) return "session-version";
  if (a.epochHash !== a.key.epochHash) return "epoch";
  return keyPolicyBlock({ login: a.login, requireTotp: a.requireTotp, connectorEnabled: a.connectorEnabled, mayMerge: a.mayMerge });
}

/** Card #1091 (review #7890): the policy refusals alone, for a key that is otherwise valid (keyRefusal ends with
 *  them, so the key lists say "Blocked" exactly when a call with the key would be refused for that reason). */
export type PolicyBlock = "must-change-password" | "totp-setup" | "connector-off" | "no-permission";
export function keyPolicyBlock(a: { login: NonNullable<KeyLogin>; requireTotp: boolean; connectorEnabled: boolean; mayMerge: boolean }): PolicyBlock | null {
  if (a.login.mustChangePassword) return "must-change-password";
  if (a.requireTotp && !a.login.totpEnabled) return "totp-setup";
  if (!a.connectorEnabled) return "connector-off";
  if (!a.mayMerge) return "no-permission";
  return null;
}

/** What the person is told: one uniform answer for a bad credential, a plain reason for policy. */
export function refusalText(r: Refusal | "malformed" | "unknown"): string {
  switch (r) {
    case "connector-off": return "The spreadsheet connector is turned off in Settings › File import.";
    case "no-permission": return MERGE_DENIED;
    case "must-change-password": return "Sign in to YoSched and change your password first, then make a new connector key.";
    case "totp-setup": return "Sign in to YoSched and set up two-factor sign-in first.";
    default: return "YoSched refused the connector key. Make a new key in YoSched (Import/Export › Connect).";
  }
}

export type KeyState = "active" | "revoked" | "expired" | "ended";
/** How a key is listed. "ended": no longer valid for a reason other than revoke or expiry (password
 *  changed, signed out everywhere, row relinked or turned off, a restore): every credential check of
 *  keyRefusal, so a key the connector refuses is never listed as working (review #7358). */
export function keyState(key: KeyRow, user: KeyUser, login: KeyLogin, epochHash: string, now: Date): KeyState {
  if (key.revokedAt) return "revoked";
  if (key.expiresAt.getTime() <= now.getTime()) return "expired";
  if (!user || user.loginId !== key.loginId || !user.isActive || !login || login.id !== key.loginId || login.sessionVersion !== key.sv || epochHash !== key.epochHash) return "ended";
  return "active";
}

/** A key's name: trimmed, single spaces, 1..KEY_NAME_MAX characters, no control characters. */
export function cleanKeyName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim().replace(/\s+/g, " ");
  if (!t || [...t].length > KEY_NAME_MAX || /[\u0000-\u001f\u007f]/.test(t)) return null;
  return t;
}
