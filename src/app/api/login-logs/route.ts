import { getSession } from "@/lib/auth-guard";
import { recentLoginLogs } from "@/lib/directory/logins";
import { NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";

async function handleGET() {
  const { error, isServerAdmin } = await getSession("users:view");
  if (error) return error;
  // Card #612 S2 (owner decision #87): sign-in history covers every schedule's logins, so only
  // a server administrator reads it.
  if (!isServerAdmin) return NextResponse.json({ error: "Only a server administrator can see the sign-in history" }, { status: 403 });

  const logs = await recentLoginLogs(100);
  // The page's field name stays userId (a cached page reads it).
  return NextResponse.json(logs.map(({ loginId, ...l }) => ({ ...l, userId: loginId })));
}

export const GET = gated(handleGET);
