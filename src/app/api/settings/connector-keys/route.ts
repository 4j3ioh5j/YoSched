import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { mergeSettingsFromRow } from "@/lib/merge-settings";
import { keyRowsFor, pruneStoppedKeys } from "@/lib/connector-key-list";

// Card #1091 (owner, 2026-12-21): everyone's spreadsheet connector keys in THIS schedule, for Settings › File Import.
// users:edit only (as the dialog's old all-keys view). Unlike the dialog's route it does not need the connector to be
// on or the merge permission: an admin can see and revoke keys while the connector is off, so a revoked key stays dead
// when it is turned back on. Stopped keys older than STOPPED_KEEP_MS are deleted first. Never a token or a hash.

const NO_STORE = { "Cache-Control": "no-store" };
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

async function handleGET() {
  const s = await getSession("users:edit");
  if (s.error) return s.error;
  const now = new Date();
  const settings = mergeSettingsFromRow(await prisma.mergeSettings.findUnique({ where: { id: "default" } }) as Record<string, unknown> | null);
  await pruneStoppedKeys(prisma, now);
  const keys = await keyRowsFor({}, { userId: s.userId!, loginId: s.loginId! }, settings, now);
  return json({ connectorEnabled: settings.connectorEnabled, keys });
}

async function handleDELETE(req: Request) {
  const s = await getSession("users:edit");
  if (s.error) return s.error;
  const id = new URL(req.url).searchParams.get("id");
  if (!id || !/^[0-9a-f]{24}$/.test(id)) return json({ error: "Which key?" }, 400);
  const n = await prisma.connectorKey.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } });
  if (n.count === 0) return json({ error: "That key is not in the list (it may already be revoked)." }, 404);
  return json({ ok: true });
}

export const GET = gated(handleGET);
export const DELETE = gated(handleDELETE);
