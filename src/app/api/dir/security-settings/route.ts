import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { getServerSettings } from "@/lib/directory/server-settings";
import { countActiveLoginsWithoutTotp, saveServerSecurity, OwnTotpRequiredError } from "@/lib/directory/logins";

// Card #612 S3a (r3 R2): the server's security settings (require two-factor sign-in, how long a
// trusted device is remembered). One set for the whole server, in the directory; only a server
// administrator reads or changes them. The answer is always what the server holds after the call.

async function current() {
  const [s, pendingLogins] = await Promise.all([getServerSettings(), countActiveLoginsWithoutTotp()]);
  return { requireTotp: s.requireTotp, deviceTrustDays: s.deviceTrustDays, pendingLogins };
}

async function handleGET() {
  const { error } = await getDirectorySession({ serverAdmin: true });
  if (error) return error;
  return NextResponse.json(await current());
}

async function handlePUT(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await req.json().catch(() => null) as { requireTotp?: unknown; deviceTrustDays?: unknown } | null;
  const requireTotp = body?.requireTotp;
  const days = body?.deviceTrustDays;
  if (typeof requireTotp !== "boolean" || typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 365) {
    return NextResponse.json({ error: "Send requireTotp (true or false) and deviceTrustDays (a whole number of days, 1 to 365)." }, { status: 400 });
  }
  try {
    await saveServerSecurity(r.actor, { requireTotp, deviceTrustDays: days });
  } catch (e) {
    if (e instanceof OwnTotpRequiredError) return NextResponse.json({ error: e.message, ...(await current()) }, { status: 409 });
    throw e; // SessionEndedError → 401, NotServerAdminError → 403 (dirRoute)
  }
  return NextResponse.json(await current());
}

export const GET = dirRoute(handleGET);
export const PUT = dirRoute(handlePUT);
