// Card #612 S3b: the bundled schedule migrations are generated, not committed; every vitest run
// regenerates them from prisma/migrations first.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sweepTestPg } from "./sweep-test-pg.mjs";

export default async function setup() {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "gen-schedule-migrations.mjs");
  execFileSync(process.execPath, [script], { stdio: "ignore" });
  // Card #785: remove the test databases a killed run left behind. Cleanup must never stop the tests.
  await sweepTestPg().catch(() => {});
}
