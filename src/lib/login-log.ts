import { headers } from "next/headers";
import { writeLoginLog } from "./directory/logins";

// Card #612 S2: sign-in history is kept in the directory (sign-in comes before any schedule).
export async function logLogin(opts: {
  email: string;
  /** The directory login, when the email named one. */
  loginId?: string;
  success: boolean;
  reason?: string;
}) {
  const hdrs = await headers();
  const forwarded = hdrs.get("x-forwarded-for");
  const ipAddress = forwarded?.split(",")[0]?.trim() || hdrs.get("x-real-ip") || null;
  const userAgent = hdrs.get("user-agent") || null;
  await writeLoginLog({ email: opts.email, loginId: opts.loginId, success: opts.success, reason: opts.reason, ipAddress, userAgent });
}
