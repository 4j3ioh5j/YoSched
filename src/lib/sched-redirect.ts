import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { SCHEDULE_HEADER, SLUG_RE } from "./address";

/** Card #612 S3a: a server page's redirect to another page of the SAME schedule (path as the
 *  app knows it, e.g. "/"). Outside a schedule address it is the plain redirect. */
export async function schedRedirect(path: string): Promise<never> {
  const a = (await headers()).get(SCHEDULE_HEADER);
  const [co, sch, extra] = (a ?? "").split("/");
  const ok = a && extra === undefined && SLUG_RE.test(co) && SLUG_RE.test(sch);
  redirect(ok ? `/${co}/${sch}${path === "/" ? "/" : path}` : path);
}
