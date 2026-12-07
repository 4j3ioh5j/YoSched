import { describe, it, expect } from "vitest";
import { createBackupKey, encodeMultiKeyBackup } from "@/lib/backup/format";
import { backupKindOf, restoreGuide, HEAD_BYTES } from "../restore-kind";

// Card #796 S1: the restore pages read a format-3 file (any one of several keys opens it) and ask for
// a key file, naming every key that fits. Without this a rollback target would call it "not a backup".
const PASS = "correct horse battery";
const head = (b: Buffer) => new Uint8Array(b.subarray(0, HEAD_BYTES));
const day = (iso: string) => `D(${iso.slice(0, 10)})`;

describe("backupKindOf, format 3 (card #796)", () => {
  it("reads every key a format-3 file opens with", async () => {
    const a = await createBackupKey(PASS, { N: 1024, createdAt: new Date("2026-11-17T01:00:00Z") });
    const b = await createBackupKey(PASS, { N: 1024, createdAt: new Date("2026-12-01T01:00:00Z") });
    const file = await encodeMultiKeyBackup({ x: 1 }, [
      { publicKey: a.publicKey, keyId: a.keyId, keyCreatedAt: a.createdAt },
      { publicKey: b.publicKey, keyId: b.keyId, keyCreatedAt: b.createdAt },
    ]);
    expect(backupKindOf(head(file))).toEqual({
      kind: "automatic-multi",
      keys: [{ keyId: a.keyId, keyCreatedAt: a.createdAt }, { keyId: b.keyId, keyCreatedAt: b.createdAt }],
    });
  });
  it("a damaged recipient list is unknown", () => {
    const enc = (h: unknown) => new TextEncoder().encode(`YOSCHED-BACKUP\n${JSON.stringify(h)}\n`);
    const r = { keyId: "0123456789abcdef", keyCreatedAt: "2026-11-17T01:00:00Z" };
    expect(backupKindOf(enc({ format: 3, recipients: [] }))).toEqual({ kind: "unknown" });
    expect(backupKindOf(enc({ format: 3, recipients: [r, r, r, r, r] }))).toEqual({ kind: "unknown" });
    expect(backupKindOf(enc({ format: 3, recipients: [{ ...r, keyId: "zz" }] }))).toEqual({ kind: "unknown" });
    expect(backupKindOf(enc({ format: 3, recipients: "x" }))).toEqual({ kind: "unknown" });
  });
});

describe("restoreGuide, format 3 (card #796)", () => {
  it("names each key by date and ID, needs a key file and that key's passphrase", () => {
    const g = restoreGuide({ kind: "automatic-multi", keys: [
      { keyId: "23e5c8d688704ce7", keyCreatedAt: "2026-11-16T20:00:00Z" },
      { keyId: "0123456789abcdef", keyCreatedAt: "2026-12-01T01:00:00Z" },
    ] }, day);
    expect(g.needsKey).toBe(true);
    expect(g.askPass).toBe(true);
    expect(g.text).toContain("D(2026-11-16)");
    expect(g.text).toContain("23e5c8d688704ce7");
    expect(g.text).toContain("D(2026-12-01)");
    expect(g.text).toContain("0123456789abcdef");
    expect(g.text).toMatch(/any one of/i);
    expect(g.passPlaceholder).toMatch(/key's passphrase/i);
  });
  it("one key reads as the plain automatic text", () => {
    const g = restoreGuide({ kind: "automatic-multi", keys: [{ keyId: "23e5c8d688704ce7", keyCreatedAt: "2026-11-16T20:00:00Z" }] }, day);
    expect(g.needsKey).toBe(true);
    expect(g.text).toMatch(/opens with the key made on D\(2026-11-16\) \(23e5c8d688704ce7\)/);
  });
});
