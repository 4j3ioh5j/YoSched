// Card #796 S3: the company page's Backup key section says what the company's key does, and the page shows it.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { companyKeySentence, keyViewOf } from "../[company]/company-key";

const server = { keyId: "5555555555555555", createdAt: "2026-11-17T01:00:00.000Z" };
const key = { keyId: "cccccccccccccccc", createdAt: "2026-12-01T01:00:00.000Z", verifiedAt: "2026-12-01T01:05:00.000Z" };

describe("the company's backup key section", () => {
  it("says which keys lock the company's schedules' backups", () => {
    expect(companyKeySentence({ key, pendingKey: null, serverKey: server }, "UTC"))
      .toBe("The company's key was made Dec 1, 2026 (cccccccccccccccc). New automatic backups of its schedules are locked with it and with the server's key: either key file opens them.");
    expect(companyKeySentence({ key: null, pendingKey: { keyId: "dddddddddddddddd", createdAt: null }, serverKey: server }, "UTC"))
      .toBe("The company has no key of its own. Its schedules' automatic backups are locked with the server's key only, so only the server's key file opens them.");
  });
  it("says what it waits for with no server key", () => {
    expect(companyKeySentence({ key: null, pendingKey: null, serverKey: null }, "UTC")).toMatch(/ No automatic backup can be made until a server administrator makes the server's key in Admin › Server\.$/);
  });
  it("the company page shows the section", () => {
    const src = readFileSync(path.join(__dirname, "../[company]/company-view.tsx"), "utf8");
    expect(src).toMatch(/<CompanyKeySection companyId=\{company\.id\}[ />]/);
  });
  it("a broken or cut-off answer is null, never a throw (review #5317)", async () => {
    const res = (body: string) => new Response(body, { status: 200 });
    expect(await keyViewOf(res(JSON.stringify({ key, pendingKey: null, serverKey: server })))).toEqual({ key, pendingKey: null, serverKey: server });
    expect(await keyViewOf(res('{"key": nu'))).toBeNull();
    expect(await keyViewOf(res("null"))).toBeNull();
    expect(await keyViewOf(res(JSON.stringify({ error: "x" })))).toBeNull();
    const src = readFileSync(path.join(__dirname, "../[company]/company-key.tsx"), "utf8");
    expect(src).not.toMatch(/\(await res\.json\(\)\) as CompanyKeyView/);
  });
});
