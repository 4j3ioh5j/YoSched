import { dirPrisma } from "./client";
import { dirWrite, type ActorClaims } from "./dir-write";
import { parsePublicAddress, publicAddress } from "../public-address";
export { otherServerOpenHref } from "../other-server-href";

// Card #613 slice 2: the other servers on this server's Admin home. Links only: a name and the server's own web
// address (an http or https origin, the rule of this server's own public address), stored as its origin; Open
// goes to that server's Admin page, where the person signs in. Nothing is fetched from them. Server
// administrators only: every write runs in dirWrite (the session and the server administrator rechecked under its
// locks), then locks the list, last. Carried in the server's backup (directory format 10, other-servers-part.ts).

export const MAX_OTHER_SERVERS = 200;
export const MAX_OTHER_SERVER_NAME = 100;

/** An add counts, then inserts: SHARE ROW EXCLUSIVE conflicts with itself, so two adds count one after the other
 *  and the cap is strict (PLAN review #5353). */
export const OTHER_SERVERS_ADD_LOCK_SQL = `LOCK TABLE yosched_dir."other_servers" IN SHARE ROW EXCLUSIVE MODE`;
/** An edit or a remove. */
export const OTHER_SERVERS_WRITE_LOCK_SQL = `LOCK TABLE yosched_dir."other_servers" IN ROW EXCLUSIVE MODE`;

export type OtherServer = { id: string; name: string; address: string; createdAt: Date; updatedAt: Date };
export type OtherServerInput = { name: string; address: string };

/** A refusal the person can act on, with the status the route answers. */
export class OtherServerError extends Error {
  constructor(message: string, public status: 400 | 404 | 409) { super(message); this.name = "OtherServerError"; }
}

export const ADDRESS_HELP = "Give the server's web address: http or https and its host name only, with no path (not /yosched).";
const STALE = "This server was changed or removed since the page loaded. Reload the page.";

/** The name and address as stored, or a 400. ownOrigin: this server's own public origin (null when unset). */
export function parseOtherServerInput(raw: { name: unknown; address: unknown }, ownOrigin: string | null): OtherServerInput {
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > MAX_OTHER_SERVER_NAME) throw new OtherServerError(`Give the server a name of 1 to ${MAX_OTHER_SERVER_NAME} characters.`, 400);
  const parsed = typeof raw.address === "string" ? parsePublicAddress(raw.address) : null;
  if (!parsed) throw new OtherServerError(ADDRESS_HELP, 400);
  if (ownOrigin && parsed.origin === ownOrigin) throw new OtherServerError("That is this server's address.", 400);
  return { name, address: parsed.origin };
}

const ownOrigin = () => publicAddress()?.origin ?? null;
const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === "P2002"
  || (e as { cause?: { code?: string } })?.cause?.code === "23505" || /23505|Unique constraint/.test(String((e as Error)?.message ?? ""));
const DUPLICATE = () => new OtherServerError("Another server in the list has that address.", 409);

/** Every other server, by name. Read only by pages that have already checked for a server administrator. */
export async function listOtherServers(): Promise<OtherServer[]> {
  return dirPrisma().otherServer.findMany({ orderBy: [{ name: "asc" }, { id: "asc" }] });
}

export async function addOtherServer(actor: ActorClaims, raw: { name: unknown; address: unknown }): Promise<OtherServer> {
  const input = parseOtherServerInput(raw, ownOrigin());
  try {
    return await dirWrite({ actor, requireServerAdmin: true, logins: [] }, async (tx) => {
      await tx.$executeRawUnsafe(OTHER_SERVERS_ADD_LOCK_SQL);
      if (await tx.otherServer.findUnique({ where: { address: input.address }, select: { id: true } })) throw DUPLICATE();
      if ((await tx.otherServer.count()) >= MAX_OTHER_SERVERS) throw new OtherServerError(`The list holds at most ${MAX_OTHER_SERVERS} servers.`, 409);
      return tx.otherServer.create({ data: input });
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw DUPLICATE();
    throw e;
  }
}

/** The page's copy of the row: its id and updatedAt (ISO). A row changed or removed since is refused. */
function seen(updatedAt: string): Date {
  const d = new Date(updatedAt);
  if (Number.isNaN(d.getTime())) throw new OtherServerError(STALE, 409);
  return d;
}

export async function editOtherServer(actor: ActorClaims, id: string, raw: { name: unknown; address: unknown }, updatedAt: string): Promise<OtherServer> {
  const input = parseOtherServerInput(raw, ownOrigin());
  const when = seen(updatedAt);
  try {
    return await dirWrite({ actor, requireServerAdmin: true, logins: [] }, async (tx) => {
      await tx.$executeRawUnsafe(OTHER_SERVERS_WRITE_LOCK_SQL);
      const other = await tx.otherServer.findUnique({ where: { address: input.address }, select: { id: true } });
      if (other && other.id !== id) throw DUPLICATE();
      const n = await tx.otherServer.updateMany({ where: { id, updatedAt: when }, data: input });
      if (n.count === 1) return (await tx.otherServer.findUnique({ where: { id } }))!;
      throw (await tx.otherServer.findUnique({ where: { id }, select: { id: true } })) ? new OtherServerError(STALE, 409) : new OtherServerError(STALE, 404);
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw DUPLICATE();
    throw e;
  }
}

export async function removeOtherServer(actor: ActorClaims, id: string, updatedAt: string): Promise<void> {
  const when = seen(updatedAt);
  await dirWrite({ actor, requireServerAdmin: true, logins: [] }, async (tx) => {
    await tx.$executeRawUnsafe(OTHER_SERVERS_WRITE_LOCK_SQL);
    const n = await tx.otherServer.deleteMany({ where: { id, updatedAt: when } });
    if (n.count === 1) return;
    throw (await tx.otherServer.findUnique({ where: { id }, select: { id: true } })) ? new OtherServerError(STALE, 409) : new OtherServerError(STALE, 404);
  });
}
