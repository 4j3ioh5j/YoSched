import { getDirectorySession } from "@/lib/auth-guard";
import { forwardToAdmin } from "./forward";

export const dynamic = "force-dynamic";

// Card #733: the companies page is now /admin.
export default async function OldCompanies() {
  return forwardToAdmin(await getDirectorySession());
}
