import { getDirectorySession } from "@/lib/auth-guard";
import { forwardToAdmin } from "../forward";

export const dynamic = "force-dynamic";

// Card #733: a company's page is now /admin/<company>.
export default async function OldCompany({ params }: { params: Promise<{ companyId: string }> }) {
  const { companyId } = await params;
  return forwardToAdmin(await getDirectorySession(), companyId);
}
