import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";

// Card #613 slice 3a: while a company is frozen for its move, schedule-data writes are refused except inside a
// NAMED exemption, whileMoving("<reason>", fn). This pins every call site and its reason: a new one fails here until
// it is added on purpose (and listed in the slice's REVIEW with why it may write while the company is moving).
const EXPECTED = [
  "src/app/api/presence/heartbeat/route.ts presence",
  "src/app/api/settings/email/route.ts derived default",
  "src/app/api/settings/scheduling-preferences/route.ts derived default",
  "src/lib/backup/auto-service.ts backup marks",
  "src/lib/backup/server-restore.ts recovery",
  "src/lib/backup/service.ts backup marks",
  "src/lib/backup/service.ts recovery",
  "src/lib/pay-periods-server.ts derived default",
];

describe("card #613 3a: the whileMoving call sites", () => {
  it("are exactly the inventoried ones, each with its reason", () => {
    const out = execFileSync("git", ["grep", "-n", "whileMoving(", "--", "src", ":!src/**/__tests__/**"], { encoding: "utf8" });
    const sites = out.split("\n").filter(Boolean)
      .filter((l) => !/export function whileMoving/.test(l))
      .map((l) => {
        const m = /^([^:]+):\d+:.*whileMoving\("([^"]+)"/.exec(l);
        return m ? `${m[1]} ${m[2]}` : `UNNAMED ${l}`;
      })
      .sort();
    expect(sites).toEqual(EXPECTED);
  });
});
