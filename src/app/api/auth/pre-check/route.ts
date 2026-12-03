import { prisma } from "@/lib/prisma";
import { checkRateLimit } from "@/lib/rate-limit";
import { isDeviceTrusted } from "@/lib/device-trust";
import { logLogin } from "@/lib/login-log";
import { findLoginByEmail, recordFailedAttempt, MAX_FAILED_ATTEMPTS, LOCKOUT_MINUTES } from "@/lib/directory/logins";
import { NextRequest, NextResponse } from "next/server";
import { compare } from "bcryptjs";
import { gated } from "@/lib/write-gate";


async function handlePOST(req: NextRequest) {
  const { email, password } = await req.json();
  if (!email || !password) {
    return NextResponse.json({ error: "Missing credentials" }, { status: 400 });
  }

  const rl = checkRateLimit(email.toLowerCase());
  if (!rl.allowed) {
    await logLogin({ email, success: false, reason: "rate_limited" });
    return NextResponse.json({ error: "Too many attempts. Try again later." }, { status: 429 });
  }

  // Card #612 S2: the sign-in is the directory login; this schedule's users row is the access.
  const login = await findLoginByEmail(email);
  if (!login) {
    await logLogin({ email, success: false, reason: "unknown_email" });
    return NextResponse.json({ error: "Invalid email or password" }, { status: 401 });
  }
  const loginId = login.id;
  const user = await prisma.user.findUnique({ where: { loginId }, select: { isActive: true } });

  if (!user || !user.isActive) {
    await logLogin({ email, loginId, success: false, reason: "account_disabled" });
    return NextResponse.json({ error: "Invalid email or password" }, { status: 401 });
  }

  if (login.lockedUntil && login.lockedUntil > new Date()) {
    const mins = Math.ceil((login.lockedUntil.getTime() - Date.now()) / 60000);
    await logLogin({ email, loginId, success: false, reason: "account_locked" });
    return NextResponse.json({ error: `Account locked. Try again in ${mins} minutes.` }, { status: 423 });
  }

  if (!login.passwordHash) {
    await logLogin({ email, loginId, success: false, reason: "no_password_set" });
    return NextResponse.json({ error: "Invalid email or password" }, { status: 401 });
  }

  const valid = await compare(password, login.passwordHash);
  if (!valid) {
    const { attempts } = await recordFailedAttempt(loginId);
    await logLogin({ email, loginId, success: false, reason: "bad_password" });
    const remaining = MAX_FAILED_ATTEMPTS - attempts;
    const msg = remaining > 0
      ? `Invalid email or password. ${remaining} attempt${remaining === 1 ? "" : "s"} remaining.`
      : `Account locked for ${LOCKOUT_MINUTES} minutes.`;
    return NextResponse.json({ error: msg }, { status: 401 });
  }

  if (login.totpEnabled) {
    const trusted = await isDeviceTrusted(login);
    if (trusted) {
      await logLogin({ email, loginId, success: true, reason: "trusted_device" });
      return NextResponse.json({ requiresTotp: false });
    }
  }

  if (!login.totpEnabled) {
    await logLogin({ email, loginId, success: true });
  }

  return NextResponse.json({ requiresTotp: login.totpEnabled });
}

export const POST = gated(handlePOST);
