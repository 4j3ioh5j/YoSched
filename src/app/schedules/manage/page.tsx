import { redirect } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";

// Card #719: the one-page "Companies and access" became the companies, company and schedule
// pages. An old bookmark leads to the companies page.
export default async function Manage() {
  const r = await getDirectorySession();
  if (r.error) redirect(r.mustChangePassword || r.mustSetUpTotp ? "/account" : "/login?relogin=1");
  redirect("/schedules/companies");
}
