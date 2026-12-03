import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../generated/dir/client";
import { poolConfigFor } from "./db-url";

// Card #612: the directory client (schema yosched_dir: companies and schedules). It holds no
// schedule data, so it is outside every schedule's write gate. S1 only reads it.

export const DIR_SCHEMA = "yosched_dir";

type DirHolder = { __yoschedDirPrisma?: { client: PrismaClient; pool: pg.Pool } };
const g = globalThis as unknown as DirHolder;

export function dirPrisma(): PrismaClient {
  if (!g.__yoschedDirPrisma) {
    const pool = new pg.Pool(poolConfigFor(DIR_SCHEMA, 4));
    pool.on("error", (e) => console.error(`[db] idle connection to the directory lost: ${e.message}`));
    g.__yoschedDirPrisma = { pool, client: new PrismaClient({ adapter: new PrismaPg(pool, { schema: DIR_SCHEMA }) }) };
  }
  return g.__yoschedDirPrisma.client;
}

/** Tests only: drop the client so the next call connects to the current DATABASE_URL. */
export async function closeDirPrisma(): Promise<void> {
  const held = g.__yoschedDirPrisma;
  g.__yoschedDirPrisma = undefined;
  if (held) { await held.client.$disconnect(); await held.pool.end(); }
}
