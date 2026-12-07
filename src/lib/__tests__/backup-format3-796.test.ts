import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import {
  encodeBackup, decodeBackup, encodeAutoBackup, encodeMultiKeyBackup, createBackupKey, readBackupHeader,
  BackupFileError, FORMAT, MAX_RECIPIENTS,
} from "@/lib/backup/format";

// Card #796 S1: envelope format 3, one file opened by any one of several keys (the server's key and
// a company's key). A random data key seals the body; each recipient gets that data key wrapped
// under its own X25519 + HKDF key. Formats 1 and 2 are unchanged.
const fast = { N: 1024 };
const PASS = "correct horse battery";
const payload = { format: 1, tables: { staff: [{ id: "s1", name: "Ann" }] } };

async function key(day: string) {
  const k = await createBackupKey(PASS, { ...fast, createdAt: new Date(`${day}T01:00:00.000Z`) });
  return { ...k, info: { publicKey: k.publicKey, keyId: k.keyId, keyCreatedAt: k.createdAt } };
}

function splitFile(file: Buffer) {
  const start = "YOSCHED-BACKUP\n".length;
  const end = file.indexOf(0x0a, start);
  return { header: JSON.parse(file.subarray(start, end + 1).toString("utf8")), start, end };
}
function withHeader(file: Buffer, mutate: (h: Record<string, unknown>) => void): Buffer {
  const { header, start, end } = splitFile(file);
  mutate(header);
  return Buffer.concat([file.subarray(0, start), Buffer.from(JSON.stringify(header) + "\n"), file.subarray(end + 1)]);
}

describe("backup format 3: several keys (card #796)", () => {
  it("reads format 3 as the newest envelope", () => {
    expect(FORMAT).toBe(3);
    expect(MAX_RECIPIENTS).toBe(4);
  });

  it("round trips with 1 to 4 keys, and every key opens it", async () => {
    const keys = [await key("2026-11-17"), await key("2026-12-01"), await key("2026-12-02"), await key("2026-12-03")];
    for (let n = 1; n <= 4; n++) {
      const file = await encodeMultiKeyBackup(payload, keys.slice(0, n).map((k) => k.info));
      for (const k of keys.slice(0, n)) {
        expect(await decodeBackup(file, PASS, { keyFile: k.keyFile })).toEqual(payload);
      }
    }
  });

  it("the header names every key, and readBackupHeader returns them", async () => {
    const a = await key("2026-11-17"); const b = await key("2026-12-01");
    const file = await encodeMultiKeyBackup(payload, [a.info, b.info]);
    const h = readBackupHeader(file);
    expect(h.format).toBe(3);
    if (h.format !== 3) throw new Error("unreachable");
    expect(h.recipients).toEqual([
      { keyId: a.keyId, keyCreatedAt: a.createdAt },
      { keyId: b.keyId, keyCreatedAt: b.createdAt },
    ]);
    const { header } = splitFile(file);
    expect(header.kdf).toBe("x25519-multi");
    for (const r of header.recipients) expect(Buffer.from(r.wrap, "base64").length).toBe(60);
  });

  it("asks for a key file, and refuses a key that fits none, naming the keys that fit", async () => {
    const a = await key("2026-11-17"); const b = await key("2026-12-01"); const other = await key("2026-10-05");
    const file = await encodeMultiKeyBackup(payload, [a.info, b.info]);
    await expect(decodeBackup(file, PASS)).rejects.toThrow(/needs a key file.*2026-11-17.*2026-12-01/);
    await expect(decodeBackup(file, PASS, { keyFile: other.keyFile })).rejects.toThrow(
      /doesn't fit this backup.*2026-11-17.*2026-12-01.*2026-10-05/);
    await expect(decodeBackup(file, "another passphrase", { keyFile: a.keyFile })).rejects.toThrow(/Wrong passphrase/);
  });

  it("refuses 0 keys, more than 4, a repeated key and a damaged public key when writing", async () => {
    const ks = [await key("2026-11-17"), await key("2026-12-01"), await key("2026-12-02"), await key("2026-12-03"), await key("2026-12-04")];
    await expect(encodeMultiKeyBackup(payload, [])).rejects.toThrow();
    await expect(encodeMultiKeyBackup(payload, ks.map((k) => k.info))).rejects.toThrow();
    await expect(encodeMultiKeyBackup(payload, [ks[0].info, ks[0].info])).rejects.toThrow();
    await expect(encodeMultiKeyBackup(payload, [{ ...ks[0].info, keyId: ks[1].keyId }])).rejects.toThrow(/damaged/);
  });

  it("refuses a tampered header, wrap, wrap length, one-time key or body", async () => {
    const a = await key("2026-11-17"); const b = await key("2026-12-01");
    const file = await encodeMultiKeyBackup(payload, [a.info, b.info]);
    const flip = (s: string) => { const x = Buffer.from(s, "base64"); x[x.length - 1] ^= 0x01; return x.toString("base64"); };
    const cases: Buffer[] = [
      withHeader(file, (h) => { (h.recipients as { keyCreatedAt: string }[])[1].keyCreatedAt = "2026-12-09T01:00:00.000Z"; }),
      withHeader(file, (h) => { const r = (h.recipients as { wrap: string }[])[0]; r.wrap = flip(r.wrap); }),
      withHeader(file, (h) => { const r = (h.recipients as { wrap: string }[])[0]; r.wrap = Buffer.from(r.wrap, "base64").subarray(0, 59).toString("base64"); }),
      withHeader(file, (h) => { const r = (h.recipients as { wrap: string }[])[0]; r.wrap = Buffer.concat([Buffer.from(r.wrap, "base64"), Buffer.alloc(1)]).toString("base64"); }),
      withHeader(file, (h) => { const r = (h.recipients as { epk: string }[])[0]; r.epk = (h.recipients as { epk: string }[])[1].epk; }),
      withHeader(file, (h) => { h.iv = Buffer.alloc(12).toString("base64"); }),
    ];
    for (const bad of cases) {
      await expect(decodeBackup(bad, PASS, { keyFile: a.keyFile })).rejects.toBeInstanceOf(BackupFileError);
    }
    const body = Buffer.from(file); body[body.length - 20] ^= 0xff;
    await expect(decodeBackup(body, PASS, { keyFile: a.keyFile })).rejects.toBeInstanceOf(BackupFileError);
  });

  it("refuses an all-zero shared secret (a low-order one-time key)", async () => {
    const a = await key("2026-11-17");
    const file = await encodeMultiKeyBackup(payload, [a.info]);
    // The X25519 point u = 0 is low order: ECDH with it gives all zeros.
    const zeroPoint = Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), Buffer.alloc(32)]).toString("base64");
    const bad = withHeader(file, (h) => { (h.recipients as { epk: string }[])[0].epk = zeroPoint; });
    await expect(decodeBackup(bad, PASS, { keyFile: a.keyFile })).rejects.toThrow(/damaged/);
    // And a recipient key that is a low-order point is refused when writing (its key id matches).
    const zeroId = createHash("sha256").update(Buffer.from(zeroPoint, "base64")).digest("hex").slice(0, 16);
    await expect(encodeMultiKeyBackup(payload, [{ publicKey: zeroPoint, keyId: zeroId, keyCreatedAt: a.createdAt }])).rejects.toThrow(/damaged/);
  });

  it("refuses a header with a bad recipient list", async () => {
    const a = await key("2026-11-17"); const b = await key("2026-12-01");
    const file = await encodeMultiKeyBackup(payload, [a.info, b.info]);
    const bads: Buffer[] = [
      withHeader(file, (h) => { h.recipients = []; }),
      withHeader(file, (h) => { h.recipients = "x"; }),
      withHeader(file, (h) => { const r = h.recipients as unknown[]; h.recipients = [r[0], r[0]]; }),
      withHeader(file, (h) => { const r = h.recipients as unknown[]; h.recipients = [r[0], r[1], r[1], r[1], r[1]]; }),
      withHeader(file, (h) => { (h.recipients as { keyId: string }[])[0].keyId = "nothex"; }),
      withHeader(file, (h) => { h.kdf = "x25519"; }),
    ];
    for (const bad of bads) {
      expect(() => readBackupHeader(bad)).toThrow(BackupFileError);
      await expect(decodeBackup(bad, PASS, { keyFile: a.keyFile })).rejects.toBeInstanceOf(BackupFileError);
    }
  });

  it("formats 1 and 2 are unchanged", async () => {
    const a = await key("2026-11-17");
    const f1 = await encodeBackup(payload, PASS, fast);
    expect(readBackupHeader(f1)).toEqual({ format: 1 });
    expect(await decodeBackup(f1, PASS)).toEqual(payload);
    const f2 = await encodeAutoBackup(payload, a.info);
    expect(readBackupHeader(f2)).toEqual({ format: 2, keyId: a.keyId, keyCreatedAt: a.createdAt });
    expect(await decodeBackup(f2, PASS, { keyFile: a.keyFile })).toEqual(payload);
  });

  it("refuses a newer format than 3", async () => {
    const a = await key("2026-11-17");
    const file = withHeader(await encodeMultiKeyBackup(payload, [a.info]), (h) => { h.format = 4; });
    await expect(decodeBackup(file, PASS, { keyFile: a.keyFile })).rejects.toThrow(/newer YoSched/);
  });
});
