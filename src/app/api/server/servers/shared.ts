import { NextResponse } from "next/server";
import { OtherServerError, type OtherServer } from "@/lib/directory/other-servers";

// Card #613 slice 2: what the other servers' routes share.

/** A request body is at most this many bytes (counted as bytes, before it is copied). */
export const MAX_BODY = 1024;

export function otherServerJson(s: OtherServer) {
  return { id: s.id, name: s.name, address: s.address, updatedAt: s.updatedAt.toISOString() };
}

/** The list's own refusals answer with their status; anything else (SessionEndedError → 401,
 *  NotServerAdminError → 403) goes on to dirRoute. */
export function otherServerRefusal(e: unknown): Response {
  if (e instanceof OtherServerError) return NextResponse.json({ error: e.message }, { status: e.status });
  throw e;
}

/** The page's copy of the row's updatedAt: an ISO time, or null. */
export function seenAt(v: unknown): string | null {
  return typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v)) ? v : null;
}
