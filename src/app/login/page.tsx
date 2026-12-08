import { redirect } from "next/navigation";
import { classifyAddress, safeAppPath } from "@/lib/address";
import { LoginPage } from "./login-form";

// Card #613 slice 3c: a signed-out visitor to a page of a company switched to another server is sent here by the
// middleware (callbackUrl = the page). The page forwards to the same page on the new server before showing the
// form: that says only that this address moved and where, which is what a forward is. Any other callbackUrl
// (another site, a directory page, a schedule API, a company that did not move) shows the form as before.
async function movedCallbackTarget(callbackUrl: string | undefined): Promise<string | null> {
  const p = safeAppPath(callbackUrl);
  if (p === "/") return null;
  // safeAppPath gives a same-site path with its query (and hash, dropped here).
  const noHash = p.split("#")[0];
  const at = noHash.indexOf("?");
  const pathname = at < 0 ? noHash : noHash.slice(0, at);
  const a = classifyAddress(pathname);
  if (a.kind !== "schedule") return null;
  // A schedule API is never a page to forward: it gets its 410 when it runs.
  if (a.rest === "/api" || a.rest.startsWith("/api/")) return null;
  const { movedForwardTarget } = await import("@/lib/directory/addresses");
  return movedForwardTarget(a.company, a.schedule, a.rest + (at < 0 ? "" : noHash.slice(at)));
}

export default async function Login({ searchParams }: { searchParams: Promise<{ callbackUrl?: string | string[] }> }) {
  const sp = await searchParams;
  const to = await movedCallbackTarget(Array.isArray(sp.callbackUrl) ? sp.callbackUrl[0] : sp.callbackUrl);
  if (to) redirect(to);
  return <LoginPage />;
}
