// Card #613 slice 4: make the first Server Admin of a new server, with no demo data (docs/SERVER-INSTALL.md).
//   cd <checkout> && pnpm run server:first-admin -- user-1@example.com "Their Name"
// Reads <checkout>/.env (DATABASE_URL) as the app's other tools do. Only on a server with no sign-in at all; it
// refuses otherwise and changes nothing. The password: YOSCHED_FIRST_ADMIN_PASSWORD (12 characters or more) if set,
// else a random one shown once here. Either way the person must change it at the first sign-in.
import "dotenv/config";
import { randomBytes } from "node:crypto";
import { hashSync } from "bcryptjs";
import { createFirstServerAdmin, firstAdminEmail, FirstAdminRefused } from "../src/lib/directory/first-admin";

async function main(): Promise<number> {
  const [rawEmail, ...nameParts] = process.argv.slice(2).filter((a) => a !== "--");
  const email = firstAdminEmail(rawEmail ?? "");
  if (!email) {
    console.error("Usage: pnpm run server:first-admin -- <email> [name]");
    return 2;
  }
  const given = process.env.YOSCHED_FIRST_ADMIN_PASSWORD;
  if (given !== undefined && given.length < 12) {
    console.error("YOSCHED_FIRST_ADMIN_PASSWORD must be 12 characters or more. Nothing was changed.");
    return 2;
  }
  const password = given ?? randomBytes(15).toString("base64url");
  try {
    await createFirstServerAdmin({ email, name: nameParts.join(" "), passwordHash: hashSync(password, 12) });
  } catch (e) {
    if (e instanceof FirstAdminRefused) { console.error(`${e.message} Nothing was changed.`); return 3; }
    throw e;
  }
  console.log(`Made the first Server Admin: ${email}`);
  if (given === undefined) {
    console.log(`Temporary password (shown once; they must change it at the first sign-in): ${password}`);
  } else {
    console.log("Their password is the one in YOSCHED_FIRST_ADMIN_PASSWORD; they must change it at the first sign-in.");
  }
  return 0;
}

main().then((code) => process.exit(code), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
