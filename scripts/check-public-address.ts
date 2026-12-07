// Card #753 slice G: deploy.sh runs this on the server before the build:
//   pnpm exec tsx scripts/check-public-address.ts "$HOME/YoSched/.env"
// The server's public address is ONE install value, AUTH_URL in the service settings file. This reads that file the
// way systemd reads it (the LAST AUTH_URL line wins; one pair of matching single or double quotes around the value is
// stripped), checks it with the app's own parser, and prints the address. It prints nothing else of the file (it
// holds secrets). A missing file, no AUTH_URL, or one the app would refuse stops the deploy before anything changes.
import { readFileSync } from "node:fs";
import { parsePublicAddress } from "../src/lib/public-address";

function abort(why: string): never {
  console.error(`ABORT: ${why}`);
  process.exit(1);
}

const file = process.argv[2];
if (!file) abort("usage: check-public-address.ts <service settings file>");

let text: string;
try {
  text = readFileSync(file, "utf8");
} catch {
  abort(`the service settings file could not be read: ${file}`);
}

let raw: string | null = null;
for (const line of text.split(/\r?\n/)) {
  if (line.startsWith("AUTH_URL=")) raw = line.slice("AUTH_URL=".length);
}
if (raw === null) abort("AUTH_URL, the server's public address, is not set in the service settings file");

let value = raw.trim();
const q = value[0];
if ((q === '"' || q === "'") && value.length >= 2 && value.endsWith(q)) value = value.slice(1, -1);

const address = parsePublicAddress(value);
if (!address) abort("AUTH_URL in the service settings file is not a public address this app accepts (an http or https origin only: no path, user, query or hash)");
console.log(`    public address: ${address.siteUrl}`);
