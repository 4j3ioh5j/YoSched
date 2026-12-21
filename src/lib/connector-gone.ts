import { NextResponse } from "next/server";

// Card #1094 (owner, 2026-12-21): the spreadsheet connector was removed. A macro still installed in someone's
// workbook calls a schedule's /api/connector/… with its old key; it gets a plain answer it shows as "YoSched answered
// 410: …", not a sign-in page. The answer reads no session and no key (the middleware lets a Bearer call reach that
// path only). The route (src/app/api/connector/[[...rest]]/route.ts) holds its schedule's write gate like every route.
export const CONNECTOR_GONE = "The spreadsheet connector was removed from YoSched. Use Import and Export in YoSched, and delete this macro from your workbook.";

export async function connectorGone(): Promise<Response> {
  return NextResponse.json({ error: CONNECTOR_GONE }, { status: 410, headers: { "Cache-Control": "no-store" } });
}
