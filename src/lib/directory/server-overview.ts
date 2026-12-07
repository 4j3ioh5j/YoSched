import { dirPrisma } from "./client";
import { getServerIdentity } from "../backup/server-auto";

// Card #613 slice 1: what the Servers section and this server's page show about this server: its name and
// id (as /api/server/name reads them) and its server administrators. Read only by pages that have
// already checked that the caller is a server administrator.

export type ServerAdmin = { id: string; name: string; email: string | null };
export type ThisServer = { id: string; name: string; admins: ServerAdmin[] };

/** The logins that are server administrators, by name. */
export async function serverAdminList(): Promise<ServerAdmin[]> {
  return dirPrisma().login.findMany({ where: { isServerAdmin: true }, select: { id: true, name: true, email: true }, orderBy: [{ name: "asc" }, { id: "asc" }] });
}

export async function thisServer(): Promise<ThisServer> {
  const [identity, admins] = await Promise.all([getServerIdentity(), serverAdminList()]);
  return { ...identity, admins };
}
