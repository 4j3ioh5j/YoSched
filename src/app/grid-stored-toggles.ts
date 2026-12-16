// Card #997: the schedule toolbar's remembered toggles (RQ, the RQ filter, PP rows).
// The server cannot read the browser's storage, so the grid starts every toggle at its
// FIRST value (the same on the server and the first browser render, so hydration matches)
// and then restores the saved choice in a layout effect, before the browser paints.
// Each FIRST value is what a browser with nothing saved shows, so a fresh browser never
// changes after the restore.

import { schedGet } from "@/lib/sched-storage";

export type RequestFilter = "all" | "approved" | "pending" | "denied";

type Readable = Pick<Storage, "getItem"> & Partial<Pick<Storage, "setItem">>;

export const SHOW_REQUESTS_FIRST = true;
export const REQUEST_FILTER_FIRST: RequestFilter = "all";
export const SHOW_PP_ROWS_FIRST = false;

function read(store: Readable | null | undefined, key: string): string | null {
  try {
    return schedGet(store, key);
  } catch {
    return null; // storage refused (private mode): the first value stands
  }
}

/** RQ overlay shown? Saved "true"/"false"; anything else keeps the default (shown). */
export function readShowRequests(store: Readable | null | undefined): boolean {
  const saved = read(store, "yosched:showRequests");
  return saved !== null ? saved === "true" : SHOW_REQUESTS_FIRST;
}

/** RQ overlay filter. An unknown saved value falls back to "all". */
export function readRequestFilter(store: Readable | null | undefined): RequestFilter {
  const saved = read(store, "yosched:requestFilter");
  return saved === "approved" || saved === "pending" || saved === "denied" ? saved : REQUEST_FILTER_FIRST;
}

/** Pay-period total rows shown? Only a saved "true" shows them (default hidden since May 2026). */
export function readShowPPRows(store: Readable | null | undefined): boolean {
  const saved = read(store, "yosched:showPPRows");
  return saved !== null ? saved === "true" : SHOW_PP_ROWS_FIRST;
}
