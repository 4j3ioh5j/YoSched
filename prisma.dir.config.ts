// Card #612: the directory schema (yosched_dir): companies and their schedules.
// Same database as the schedules; its own schema, migrations and generated client.
//   generate: env -u DATABASE_URL npx prisma generate --config prisma.dir.config.ts
//   migrate:  npx prisma migrate deploy --config prisma.dir.config.ts
import "dotenv/config";
import { defineConfig } from "prisma/config";

export const DIR_SCHEMA = "yosched_dir";

function dirUrl(): string | undefined {
  const raw = process.env["DATABASE_URL"];
  if (!raw) return undefined;
  const url = new URL(raw);
  url.searchParams.set("schema", DIR_SCHEMA);
  return url.toString();
}

export default defineConfig({
  schema: "prisma/dir/schema.prisma",
  migrations: { path: "prisma/dir/migrations" },
  datasource: { url: dirUrl() },
});
