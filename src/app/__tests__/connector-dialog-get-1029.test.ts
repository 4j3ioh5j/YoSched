import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { auditGroups, parseKeyList, type AuditRow } from "../connector-dialog";

// Card #1029 S3: the Connect dialog offers "Also allow Get", shows each key's scope (wire compat: no scope = Send
// only) and lists the person's own Get/confirm record, kept for keys that are no longer listed (review #7462 W3).

const src = readFileSync(join(__dirname, "../../..", "src/app/connector-dialog.tsx"), "utf8");
const key = (id: string, scope?: string) => ({ id, name: id, createdAt: "2027-01-01T00:00:00Z", expiresAt: "2027-01-08T00:00:00Z", lastUsedAt: null, state: "active", mine: true, owner: "P", ...(scope ? { scope } : {}) });
const row = (keyId: string, i: number): AuditRow => ({ at: `2027-01-0${(i % 9) + 1}T00:00:00Z`, keyId, keyName: `Key ${keyId}`, kind: i % 2 ? "confirm" : "get", cells: i, outcome: "ok" });

describe("card #1029 S3: the keys reply", () => {
  it("a key without scope (an older server) is Send only; an unknown scope too; send-get is kept", () => {
    const l = parseKeyList({ maxDays: 90, canManageAll: false, keys: [key("a"), key("b", "send-get"), key("c", "get"), key("d", "send")] })!;
    expect(l.keys.map((k) => k.scope)).toEqual(["send", "send-get", "send", "send"]);
  });
  it("an older server's reply: no Get choice (maxGetDays null), no record", () => {
    const l = parseKeyList({ maxDays: 90, canManageAll: true, keys: [] })!;
    expect(l).toMatchObject({ maxDays: 90, maxGetDays: null, canManageAll: true, audit: [] });
  });
  it("a reply that is not a key list → null", () => {
    expect(parseKeyList(null)).toBeNull();
    expect(parseKeyList({ keys: [] })).toBeNull();
    expect(parseKeyList({ maxDays: 90, keys: "x" })).toBeNull();
  });
  it("malformed record rows are dropped", () => {
    const l = parseKeyList({ maxDays: 90, maxGetDays: 7, canManageAll: false, keys: [], audit: [row("a", 1), { keyId: 3 }, null] })!;
    expect(l.audit).toEqual([row("a", 1)]);
    expect(l.maxGetDays).toBe(7);
  });
});

describe("card #1029 S3: the record by key", () => {
  it("keys still listed first; a key no longer listed goes under Earlier keys; at most 20 rows a key, with the count", () => {
    const audit = [...Array.from({ length: 25 }, (_, i) => row("a", i)), row("gone", 1), row("gone", 2)];
    const g = auditGroups(audit, new Set(["a"]));
    expect(g.listed).toHaveLength(1);
    expect(g.listed[0]).toMatchObject({ keyId: "a", keyName: "Key a", count: 25 });
    expect(g.listed[0].rows).toHaveLength(20);
    expect(g.listed[0].rows[0]).toEqual(audit[0]);
    expect(g.earlier).toEqual([{ keyId: "gone", keyName: "Key gone", count: 2, rows: [row("gone", 1), row("gone", 2)] }]);
  });
});

describe("card #1029 S3: the dialog's wiring", () => {
  it("sends `get` only when chosen; the days cap follows the choice; the checkbox only when the server offers Get", () => {
    expect(src).toContain("...(allowGet ? { get: true } : {})");
    expect(src).toContain("const dayCap = list ? (allowGet && list.maxGetDays !== null ? list.maxGetDays : list.maxDays) : 0;");
    expect(src).toContain("Number(days.trim()) <= dayCap");
    expect(src).toMatch(/\{list\.maxGetDays !== null && \(\s*<label data-connector-allow-get/);
    expect(src).toContain("Also allow Get from YoSched (your spreadsheet reads the cells YoSched would write");
    // Card #1091: the key table moved to connector-keys-list.tsx (shared with Settings › File Import).
    expect(readFileSync(join(__dirname, "../../..", "src/app/connector-keys-list.tsx"), "utf8")).toContain(`{k.scope === "send-get" ? "Send and Get" : "Send only"}`);
    expect(src).toContain("Earlier keys");
  });
});
