import { gated } from "@/lib/write-gate";
import { connectorGone } from "@/lib/connector-gone";

// Card #1094: every call to a schedule's /api/connector/… answers 410 (src/lib/connector-gone.ts).
export const GET = gated(connectorGone);
export const POST = gated(connectorGone);
export const PUT = gated(connectorGone);
export const PATCH = gated(connectorGone);
export const DELETE = gated(connectorGone);
