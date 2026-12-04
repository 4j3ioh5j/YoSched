import { dirPrisma } from "./client";

// Card #612 S3a: the server's security settings (sign-in policy for every login), in the
// directory. The first schedule's two old columns are only a compatibility copy (for a rollback).

export type ServerSecurity = { requireTotp: boolean; deviceTrustDays: number };

export const DEFAULT_SERVER_SECURITY: ServerSecurity = { requireTotp: false, deviceTrustDays: 30 };

export async function getServerSettings(): Promise<ServerSecurity> {
  const row = await dirPrisma().serverSettings.findUnique({ where: { id: "default" }, select: { requireTotp: true, deviceTrustDays: true } });
  return row ?? DEFAULT_SERVER_SECURITY;
}
