/**
 * Card #1091: the key lists (Import/Export › Connect: a person's own; Settings › File Import: everyone's) and the
 * cleanup of stopped keys, in one place, so both lists always say the same thing about the same key.
 *
 * A stopped key (revoked, or past its end date) is deleted STOPPED_KEEP_MS after it stopped, each time a list is read
 * or a key is made. A key that "ended" (password changed, signed out everywhere, row reset or turned off) has no
 * stored stop time: it is listed as stopped and deleted STOPPED_KEEP_MS after its end date. Deleting a key takes its
 * sent workbook with it (connector_files cascade; unreadable anyway once the key stopped); the Get audit has no
 * foreign key and stays. The key tables never travel in a backup (EXCLUDED_TABLES).
 */
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "./prisma";
import { getLogin } from "./directory/logins";
import { getEpoch } from "./auth-epoch";
import { epochHash } from "./device-trust";
import { isTotpRequired } from "./auth-guard";
import { effectivePermissions } from "./permissions";
import { mayMerge, type MergeSettings } from "./merge-settings";
import { keyPolicyBlock, keyState, type KeyState, type PolicyBlock } from "./connector-key";
import { SCOPE_GET, SCOPE_SEND } from "./connector-get";

/** How long a stopped key stays listed (under "Show stopped keys") before it is deleted. */
export const STOPPED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

type KeyDb = { connectorKey: Pick<Prisma.ConnectorKeyDelegate, "deleteMany"> };

/** Deletes every key of this schedule that stopped (revoked or ended) more than STOPPED_KEEP_MS ago. */
export async function pruneStoppedKeys(db: KeyDb, now: Date): Promise<number> {
  const before = new Date(now.getTime() - STOPPED_KEEP_MS);
  const r = await db.connectorKey.deleteMany({ where: { OR: [{ revokedAt: { lt: before } }, { expiresAt: { lt: before } }] } });
  return r.count;
}

export type KeyListRow = {
  id: string; name: string; createdAt: string; expiresAt: string; lastUsedAt: string | null;
  state: KeyState; mine: boolean; scope: typeof SCOPE_GET | typeof SCOPE_SEND; owner: string;
  /** Card #1091 (review #7890): a working key a call would still refuse, and why (null: nothing blocks it). */
  blockedBy: PolicyBlock | null;
};

/** The keys matching `where`, newest first, with their state read now (the same reads a call with the key makes). */
export async function keyRowsFor(where: Prisma.ConnectorKeyWhereInput, viewer: { userId: string; loginId: string }, settings: MergeSettings, now: Date): Promise<KeyListRow[]> {
  const keys = await prisma.connectorKey.findMany({
    where,
    orderBy: { createdAt: "desc" },
    include: { user: { select: { id: true, name: true, loginId: true, isActive: true, group: { select: { permissions: true } } } } },
  });
  const loginIds = [...new Set(keys.map((k) => k.loginId))];
  const [found, epoch, requireTotp] = await Promise.all([Promise.all(loginIds.map((id) => getLogin(id))), getEpoch(), isTotpRequired()]);
  const logins = new Map(found.filter((l) => l).map((l) => [l!.id, l!]));
  const eh = epochHash(epoch);
  return keys.map((k) => {
    const login = logins.get(k.loginId) ?? null;
    const state = keyState(k, k.user, login, eh, now);
    const blockedBy = state === "active" && login
      ? keyPolicyBlock({ login, requireTotp, connectorEnabled: settings.connectorEnabled, mayMerge: mayMerge(effectivePermissions(k.user.group), settings) })
      : null;
    return {
      id: k.id, name: k.name, createdAt: k.createdAt.toISOString(), expiresAt: k.expiresAt.toISOString(),
      lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
      state,
      mine: k.userId === viewer.userId && k.loginId === viewer.loginId,
      scope: k.scope === SCOPE_GET ? SCOPE_GET : SCOPE_SEND,
      owner: k.user.name,
      blockedBy,
    };
  });
}
