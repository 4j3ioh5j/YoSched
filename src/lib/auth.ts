import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { compare } from "bcryptjs";
import { authConfig } from "./auth.config";
import { decrypt } from "./crypto";
import { isDeviceTrusted } from "./device-trust";
import { checkRateLimit } from "./rate-limit";
import { logLogin } from "./login-log";
import { getEpoch } from "./auth-epoch";
import { getServerSettings } from "./directory/server-settings";
import { findLoginByEmail, recordFailedAttempt, clearFailedAttempts, loginActiveAnywhere } from "./directory/logins";
import type { SecondFactor } from "./require-totp";

async function requireTotpOn(): Promise<boolean> {
  return (await getServerSettings()).requireTotp === true;
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  ...authConfig,
  providers: [
    Credentials({
      id: "credentials",
      credentials: {
        email: {},
        password: {},
        totpCode: {},
      },
      async authorize(credentials) {
        const email = credentials?.email as string;
        const password = credentials?.password as string;
        const totpCode = credentials?.totpCode as string | undefined;
        if (!email || !password) return null;

        const rl = checkRateLimit(email.toLowerCase());
        if (!rl.allowed) return null;

        // Card #319: the epoch is read BEFORE the login, so a restore landing in between leaves
        // the token naming the old epoch (refused), never a new epoch with pre-restore data.
        const epoch = await getEpoch();
        // Card #612 S3a: sign-in names no schedule. The login may sign in while it has an active
        // users row in ANY ready schedule; each schedule then checks its own row on every request.
        const login = await findLoginByEmail(email);
        if (!login) return null;
        if (!(await loginActiveAnywhere(login.id))) return null;
        if (login.lockedUntil && login.lockedUntil > new Date()) return null;
        if (!login.passwordHash) return null; // no password set yet

        const valid = await compare(password, login.passwordHash);
        if (!valid) {
          await recordFailedAttempt(login.id);
          return null;
        }

        let totpVerifiedAt: number | undefined;
        let secondFactor: SecondFactor = "none";
        if (login.totpEnabled && login.totpSecret) {
          const trusted = await isDeviceTrusted(login);
          if (trusted) secondFactor = "trusted";
          else {
            if (!totpCode) return null;
            const secret = decrypt(login.totpSecret);
            const { verifySync } = await import("otplib");
            const result = verifySync({ token: totpCode, secret });
            if (!result.valid) {
              await recordFailedAttempt(login.id);
              await logLogin({ email, loginId: login.id, success: false, reason: "bad_totp" });
              return null;
            }
            await logLogin({ email, loginId: login.id, success: true, reason: "totp_verified" });
            totpVerifiedAt = Date.now();
            secondFactor = "totp";
          }
        }

        await clearFailedAttempts(login.id);

        return {
          // token.sub = the LOGIN id; getSession finds the schedule's users row from it.
          // Card #612 S3a: login claims only. Group and permissions belong to each schedule and are
          // read per request there (getSession), never carried in the token.
          id: login.id, email: login.email, name: login.name, totpVerifiedAt,
          mustChangePassword: login.mustChangePassword,
          // Card #319: what this session proved and its generation. getSession judges them
          // against the database on every call; mustSetUpTotp only steers page redirects.
          secondFactor, sv: login.sessionVersion, ep: epoch,
          mustSetUpTotp: secondFactor === "none" && !login.totpEnabled && (await requireTotpOn()),
        };
      },
    }),
  ],
});
