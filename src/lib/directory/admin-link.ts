import { isAnyCompanyAdmin } from "./company-admin";

// Card #733: the top menu's Admin link is for server administrators and company administrators
// (owner decision #100), never for a schedule's own Admin group alone. It only shows the way: every
// Admin page and every /api/dir action checks the login again. A failed read hides the link.
export async function showsAdminLink(loginId: string | null | undefined, isServerAdmin: boolean | undefined,
  companyAdmin: (loginId: string) => Promise<boolean> = isAnyCompanyAdmin): Promise<boolean> {
  if (isServerAdmin) return true;
  if (!loginId) return false;
  try { return await companyAdmin(loginId); } catch { return false; }
}
