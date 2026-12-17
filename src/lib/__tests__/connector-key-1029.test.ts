import { describe, it, expect } from "vitest";
import { cleanKeyName, hashSecret, hasBearer, keyRefusal, keyState, newConnectorKey, parseBearer, POLICY_REFUSALS, refusalText, secretMatches, type KeyRow, type KeyUser, type KeyLogin } from "../connector-key";
import { hasBearer as bareHasBearer } from "../connector-bearer";

// Card #1029 S1: the connector key's format and its whole validity rule (pure). The database side is
// connector-auth-db-1029.test.ts.

const NOW = new Date("2027-01-10T12:00:00Z");
const k = newConnectorKey();
const KEY: KeyRow = { userId: "u1", loginId: "L1", secretHash: k.secretHash, sv: 3, epochHash: "e".repeat(16), expiresAt: new Date("2027-02-01T00:00:00Z"), revokedAt: null };
type Args = Parameters<typeof keyRefusal>[0];
const LOGIN = { id: "L1", sessionVersion: 3, mustChangePassword: false, totpEnabled: false };
const USER = { id: "u1", loginId: "L1", isActive: true };
const OK: Args & { user: NonNullable<KeyUser>; login: NonNullable<KeyLogin> } = {
  secret: k.secret, key: KEY, user: USER, login: LOGIN,
  epochHash: "e".repeat(16), requireTotp: false, connectorEnabled: true, mayMerge: true, now: NOW,
};

describe("card #1029: key format", () => {
  it("a new key: 24 hex id, 43-char secret, only the hash kept, parsed back from its header", () => {
    expect(k.token).toMatch(/^ysk_[0-9a-f]{24}_[A-Za-z0-9_-]{43}$/);
    expect(k.secretHash).toBe(hashSecret(k.secret));
    expect(k.secretHash).not.toContain(k.secret);
    expect(parseBearer(`Bearer ${k.token}`)).toEqual({ id: k.id, secret: k.secret });
    expect(newConnectorKey().token).not.toBe(k.token);
  });
  it("refuses anything else: no header, other schemes, extra text, a long header, a bad id or secret", () => {
    for (const h of [null, undefined, "", k.token, `Basic ${k.token}`, `Bearer ${k.token} x`, `Bearer ${k.token}x`, `Bearer ysk_${"g".repeat(24)}_${k.secret}`, `Bearer ysk_${k.id}_short`, `Bearer ${"a".repeat(300)}`]) {
      expect(parseBearer(h), String(h)).toBeNull();
    }
  });
  it("hasBearer only says a Bearer header is there (the same function the middleware imports)", () => {
    expect(hasBearer).toBe(bareHasBearer);
    expect(hasBearer("Bearer anything")).toBe(true);
    for (const h of [null, "", "Bearer ", "Basic x", "bearer x"]) expect(hasBearer(h), String(h)).toBe(false);
  });
  it("secretMatches compares the hash, and a malformed stored hash never matches", () => {
    expect(secretMatches(k.secret, k.secretHash)).toBe(true);
    expect(secretMatches(newConnectorKey().secret, k.secretHash)).toBe(false);
    expect(secretMatches(k.secret, "zz")).toBe(false);
  });
});

describe("card #1029: keyRefusal (every check, in order)", () => {
  it("a valid key", () => expect(keyRefusal(OK)).toBeNull());
  const cases: [string, Partial<Args>, string][] = [
    ["wrong secret", { secret: newConnectorKey().secret }, "secret"],
    ["revoked", { key: { ...KEY, revokedAt: NOW } }, "revoked"],
    ["expired (at the instant)", { key: { ...KEY, expiresAt: NOW } }, "expired"],
    ["users row deleted", { user: null }, "user-gone"],
    ["row reset to a shell", { user: { id: "u1", loginId: null, isActive: true } }, "relinked"],
    ["row linked to another login (same sv)", { user: { id: "u1", loginId: "L2", isActive: true }, login: { id: "L2", sessionVersion: 3, mustChangePassword: false, totpEnabled: false } }, "relinked"],
    ["row turned off", { user: { id: "u1", loginId: "L1", isActive: false } }, "user-inactive"],
    ["login deleted", { login: null }, "login-gone"],
    ["password changed / signed out everywhere", { login: { ...OK.login, sessionVersion: 4 } }, "session-version"],
    ["epoch rotated", { epochHash: "f".repeat(16) }, "epoch"],
    ["password must be changed", { login: { ...OK.login, mustChangePassword: true } }, "must-change-password"],
    ["2FA required, not set up", { requireTotp: true }, "totp-setup"],
    ["connector off", { connectorEnabled: false }, "connector-off"],
    ["merge permission lost", { mayMerge: false }, "no-permission"],
  ];
  for (const [name, change, want] of cases) it(name, () => expect(keyRefusal({ ...OK, ...change })).toBe(want));
  it("2FA required and set up: valid", () => expect(keyRefusal({ ...OK, requireTotp: true, login: { ...OK.login, totpEnabled: true } })).toBeNull());
  it("credential refusals share one text; policy ones say why", () => {
    for (const r of ["secret", "revoked", "expired", "relinked", "session-version", "unknown", "malformed"] as const) expect(refusalText(r)).toBe(refusalText("secret"));
    for (const r of POLICY_REFUSALS) expect(refusalText(r)).not.toBe(refusalText("secret"));
  });
});

describe("card #1029: keyState and names", () => {
  it("lists active, revoked, expired and ended keys", () => {
    expect(keyState(KEY, OK.user, OK.login, OK.epochHash, NOW)).toBe("active");
    expect(keyState({ ...KEY, revokedAt: NOW }, OK.user, OK.login, OK.epochHash, NOW)).toBe("revoked");
    expect(keyState({ ...KEY, expiresAt: NOW }, OK.user, OK.login, OK.epochHash, NOW)).toBe("expired");
    expect(keyState(KEY, OK.user, { ...OK.login, sessionVersion: 9 }, OK.epochHash, NOW)).toBe("ended");
    expect(keyState(KEY, { ...OK.user, loginId: "L2" }, OK.login, OK.epochHash, NOW)).toBe("ended");
    expect(keyState(KEY, OK.user, OK.login, "x".repeat(16), NOW)).toBe("ended");
    // Review #7358: a key whose users row is turned off is refused at use, so it is not listed as working.
    expect(keyState(KEY, { ...OK.user, isActive: false }, OK.login, OK.epochHash, NOW)).toBe("ended");
    expect(keyState(KEY, null, OK.login, OK.epochHash, NOW)).toBe("ended");
  });
  it("cleanKeyName trims, keeps 1..60 characters, refuses control characters", () => {
    expect(cleanKeyName("  Office   PC ")).toBe("Office PC");
    for (const v of ["", "   ", "a".repeat(61), "a\u0007b", 5, null]) expect(cleanKeyName(v), String(v)).toBeNull();
    expect(cleanKeyName("é".repeat(60))).toBe("é".repeat(60));
  });
});

describe("card #1029: the File merge settings for the connector", () => {
  it("off by default with 90-day keys; a stored row missing them reads the defaults", async () => {
    const { MERGE_SETTINGS_DEFAULTS, mergeSettingsFromRow } = await import("../merge-settings");
    expect(MERGE_SETTINGS_DEFAULTS.connectorEnabled).toBe(false);
    expect(MERGE_SETTINGS_DEFAULTS.connectorKeyDays).toBe(90);
    expect(mergeSettingsFromRow({ maxUploadMb: 10 }).connectorEnabled).toBe(false);
    expect(mergeSettingsFromRow({ connectorEnabled: "yes", connectorKeyDays: 999 })).toMatchObject({ connectorEnabled: false, connectorKeyDays: 90 });
  });
  it("a save from an older page (without the connector settings) is refused, never read as off", async () => {
    const { MERGE_SETTINGS_DEFAULTS, parseMergeSettings } = await import("../merge-settings");
    const full = { ...MERGE_SETTINGS_DEFAULTS, connectorEnabled: true, connectorKeyDays: 30 };
    expect(parseMergeSettings(full)).toMatchObject({ ok: true, value: { connectorEnabled: true, connectorKeyDays: 30 } });
    for (const k of ["connectorEnabled", "connectorKeyDays"] as const) {
      const old: Record<string, unknown> = { ...full };
      delete old[k];
      expect(parseMergeSettings(old), k).toMatchObject({ ok: false });
    }
    for (const d of [0, 366, 1.5, "30"]) expect(parseMergeSettings({ ...full, connectorKeyDays: d }), String(d)).toMatchObject({ ok: false });
    expect(parseMergeSettings({ ...full, connectorEnabled: "true" })).toMatchObject({ ok: false });
  });
});
