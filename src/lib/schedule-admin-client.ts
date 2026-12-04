// Card #612 S3b: what the New schedule and Copy schedule forms send, and what they do with the answer.
// Pure (the fetch is passed in), so it is tested without a browser.

export type NewScheduleForm = { companyId: string; name: string; slug: string };
export type CopyScheduleForm = { sourceScheduleId: string; name: string; slug: string; withAccess: boolean };
export type SubmitResult = { ok: true; href: string } | { ok: false; error: string };

/** When the answer is lost, the schedule may or may not exist: never say "nothing was made". */
export const UNKNOWN = "No answer came back, so the schedule may or may not have been made. Reload this page to check before trying again.";

type Fetcher = (url: string, init: RequestInit) => Promise<Pick<Response, "ok" | "status" | "json">>;

/** POST the form; on success the page to load is the new schedule's own address (a full page load:
 *  the browser's stored state belongs to one schedule). */
export async function submitScheduleForm(basePath: string, form: { kind: "new"; body: NewScheduleForm } | { kind: "copy"; body: CopyScheduleForm }, fetcher: Fetcher): Promise<SubmitResult> {
  const url = `${basePath}/api/dir/schedules${form.kind === "copy" ? "/copy" : ""}`;
  let res: Awaited<ReturnType<Fetcher>>;
  try {
    res = await fetcher(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(form.body) });
  } catch {
    // The request may have reached the server and finished before its answer was lost.
    return { ok: false, error: UNKNOWN };
  }
  const data = (await res.json().catch(() => null)) as { address?: unknown; error?: unknown } | null;
  if (res.ok && typeof data?.address === "string" && /^[a-z0-9-]+\/[a-z0-9-]+$/.test(data.address)) {
    return { ok: true, href: `${basePath}/${data.address}/` };
  }
  if (res.ok) return { ok: false, error: "The schedule was made, but its address couldn't be read. Reload this page to find it." };
  if (res.status === 401) return { ok: false, error: "Your session ended. Sign in again." };
  if (typeof data?.error === "string" && data.error) return { ok: false, error: data.error };
  // No answer from the app itself (a proxy's error page, a timeout): the outcome is unknown.
  return { ok: false, error: res.status >= 500 ? UNKNOWN : `The schedule wasn't made (error ${res.status}).` };
}
