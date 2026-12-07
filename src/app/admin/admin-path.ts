// Card #733: the Admin area, by web address: /admin, /admin/<company>, /admin/<company>/<schedule>.
// Card #613: in a module of its own (no "use client"), so a server page can call adminHref: an export of a
// client module is only a reference on the server, and calling it there fails.

export const ADMIN_PATH = "/admin";
export const adminHref = (company?: string, schedule?: string) =>
  [ADMIN_PATH, company, schedule].filter((x) => x !== undefined).map((x, i) => (i ? encodeURIComponent(x as string) : x)).join("/");
