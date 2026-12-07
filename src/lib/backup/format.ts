import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync,
  hkdfSync, randomBytes, scrypt as scryptCb, type KeyObject, type ScryptOptions,
} from "node:crypto";
import { gzip as gzipCb, createGunzip } from "node:zlib";
import { promisify } from "node:util";

// Card #314: the .yosched-backup envelope.
//   line 1  "YOSCHED-BACKUP"
//   line 2  header JSON (authenticated as AAD)
//   rest    AES-256-GCM( gzip( JSON payload ) ) || 16-byte tag
// Format 1 (Download, safety copies): {format:1, kdf:"scrypt", N, r, p, salt, iv}; the key comes
//   from the passphrase with scrypt; the passphrase is never stored.
// Format 2 (card #315, automatic backups): {format:2, kdf:"x25519", keyId, keyCreatedAt, epk, iv};
//   a fresh one-time X25519 key per file meets the install's public key (ECDH), and HKDF-SHA256
//   (salt = the one-time public key, info "yosched-backup-v2") gives the AES key. Only the key
//   file — the private key sealed with the admin's passphrase, never kept on the server — opens it.
//
// Format 3 (card #796, automatic backups at every level): {format:3, kdf:"x25519-multi", iv,
//   recipients:[{keyId, keyCreatedAt, epk, wrap}]} with 1 to 4 recipients (the server's key, and a
//   company's key). A random 32-byte data key seals the body (header line as AAD). For each recipient a
//   one-time X25519 key meets its public key; HKDF-SHA256 (salt = the one-time public key, info
//   "yosched-backup-v3:"+keyId) gives a key that seals the data key: wrap = base64(iv 12 || AES-256-GCM
//   ciphertext 32 || tag 16), AAD "yosched-wrap-v3:"+keyId. An all-zero shared secret is refused.
//
// Key file ("YOSCHED-KEY"): {format:1, kdf:"scrypt", N, r, p, salt, iv, keyId, createdAt} then
//   AES-256-GCM(PKCS#8 private key) || tag, header as AAD. keyId = first 16 hex of sha256(SPKI).

export const FORMAT = 3; // the newest envelope this YoSched reads
/** Format 3: the most keys one file is locked to. */
export const MAX_RECIPIENTS = 4;
export const MIN_PASSPHRASE = 12;
const MAGIC = "YOSCHED-BACKUP\n";
const KEY_MAGIC = "YOSCHED-KEY\n";
const TAG_LEN = 16;
const DEFAULT_N = 131072; // 2^17
const MAX_N = 1 << 20;
const HKDF_INFO = "yosched-backup-v2";
const HKDF_INFO_V3 = "yosched-backup-v3:";
const WRAP_AAD_V3 = "yosched-wrap-v3:";
const WRAP_LEN = 12 + 32 + TAG_LEN;
/** A key file is tiny; anything larger isn't one. */
export const MAX_KEY_FILE_BYTES = 16 * 1024;

// The restore limits. Every producer (Download, safety copy, automatic backup) refuses a file
// over them, so no file is ever made that a restore would refuse (card #315 plan r1).
export const MAX_FILE_BYTES = 100 * 1024 * 1024; // the upload limit
export const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024; // 1 GB of JSON once unzipped
export type Limits = { maxFileBytes?: number; maxUnpackedBytes?: number };

export class BackupFileError extends Error {
  constructor(message: string) { super(message); this.name = "BackupFileError"; }
}
/** Card #612 S2c: a file that is fine but can't be restored in the server's current state (409). */
export class BackupConflictError extends BackupFileError {
  constructor(message: string) { super(message); this.name = "BackupConflictError"; }
}
const TOO_LARGE = "This backup would be too large to restore, so it wasn't made and nothing was changed";

const gzip = promisify(gzipCb);
function scrypt(pass: string, salt: Buffer, keylen: number, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => scryptCb(pass, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))));
}
const kdfOpts = (N: number, r: number, p: number): ScryptOptions => ({ N, r, p, maxmem: 256 * N * r + 1024 * 1024 });

type ScryptHeader = { kdf: "scrypt"; N: number; r: number; p: number; salt: string; iv: string };
type Header1 = ScryptHeader & { format: 1 };
type Header2 = { format: 2; kdf: "x25519"; keyId: string; keyCreatedAt: string; epk: string; iv: string };
type Recipient3 = { keyId: string; keyCreatedAt: string; epk: string; wrap: string };
type Header3 = { format: 3; kdf: "x25519-multi"; iv: string; recipients: Recipient3[] };
type KeyHeader = ScryptHeader & { format: 1; keyId: string; createdAt: string };

const okInt = (v: unknown, lo: number, hi: number) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
const okScrypt = (h: ScryptHeader) => h.kdf === "scrypt" && okInt(h.N, 1024, MAX_N) && (h.N & (h.N - 1)) === 0
  && okInt(h.r, 1, 16) && okInt(h.p, 1, 4) && typeof h.salt === "string" && typeof h.iv === "string";
const isKeyId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{16}$/.test(v);
const isIso = (v: unknown): v is string => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));

function newScryptHeader(N: number): ScryptHeader {
  return { kdf: "scrypt", N, r: 8, p: 1, salt: randomBytes(16).toString("base64"), iv: randomBytes(12).toString("base64") };
}
const scryptKey = (pass: string, h: ScryptHeader) => scrypt(pass, Buffer.from(h.salt, "base64"), 32, kdfOpts(h.N, h.r, h.p));

function seal(key: Buffer, iv: string, aad: Buffer, data: Buffer): Buffer {
  const cipher = createCipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  cipher.setAAD(aad);
  return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
}
function unseal(key: Buffer, iv: string, aad: Buffer, body: Buffer, damaged: string): Buffer {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
    decipher.setAAD(aad);
    decipher.setAuthTag(body.subarray(body.length - TAG_LEN));
    return Buffer.concat([decipher.update(body.subarray(0, body.length - TAG_LEN)), decipher.final()]);
  } catch {
    throw new BackupFileError(damaged);
  }
}

/** JSON → gzip, refusing anything a restore would refuse to unpack. */
async function pack(payload: unknown, limits: Limits): Promise<Buffer> {
  let json: Buffer;
  try { json = Buffer.from(JSON.stringify(payload)); } catch (e) {
    if (e instanceof RangeError) throw new BackupFileError(TOO_LARGE); // larger than a JS string can hold
    throw e;
  }
  if (json.length > (limits.maxUnpackedBytes ?? MAX_UNPACKED_BYTES)) throw new BackupFileError(TOO_LARGE);
  return gzip(json);
}
function capFile(file: Buffer, limits: Limits): Buffer {
  if (file.length > (limits.maxFileBytes ?? MAX_FILE_BYTES)) throw new BackupFileError(TOO_LARGE);
  return file;
}
const tooShort = () => new BackupFileError(`The passphrase must be at least ${MIN_PASSPHRASE} characters`);

/** Format 1: a file locked with a passphrase (Download, and the safety copy before a restore). */
export async function encodeBackup(payload: unknown, passphrase: string, opts: { N?: number; limits?: Limits } = {}): Promise<Buffer> {
  if (passphrase.length < MIN_PASSPHRASE) throw tooShort();
  const header: Header1 = { format: 1, ...newScryptHeader(opts.N ?? DEFAULT_N) };
  const headerBytes = Buffer.from(JSON.stringify(header) + "\n");
  const packed = await pack(payload, opts.limits ?? {});
  const key = await scryptKey(passphrase, header);
  return capFile(Buffer.concat([Buffer.from(MAGIC), headerBytes, seal(key, header.iv, headerBytes, packed)]), opts.limits ?? {});
}

export type PublicKeyInfo = { publicKey: string; keyId: string; keyCreatedAt: string };

const keyIdOf = (spkiDer: Buffer) => createHash("sha256").update(spkiDer).digest("hex").slice(0, 16);
function aesKey(shared: Buffer, epkDer: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, epkDer, HKDF_INFO, 32));
}

/** Format 2: an automatic backup, locked with the install's public key. */
export async function encodeAutoBackup(payload: unknown, key: PublicKeyInfo, limits: Limits = {}): Promise<Buffer> {
  const spki = Buffer.from(key.publicKey, "base64");
  const recipient = createPublicKey({ key: spki, format: "der", type: "spki" });
  if (recipient.asymmetricKeyType !== "x25519" || keyIdOf(spki) !== key.keyId) throw new Error("The automatic backup key is damaged");
  const eph = generateKeyPairSync("x25519");
  const epkDer = eph.publicKey.export({ format: "der", type: "spki" });
  const header: Header2 = { format: 2, kdf: "x25519", keyId: key.keyId, keyCreatedAt: key.keyCreatedAt, epk: epkDer.toString("base64"), iv: randomBytes(12).toString("base64") };
  const headerBytes = Buffer.from(JSON.stringify(header) + "\n");
  const packed = await pack(payload, limits);
  const k = aesKey(diffieHellman({ privateKey: eph.privateKey, publicKey: recipient }), epkDer);
  return capFile(Buffer.concat([Buffer.from(MAGIC), headerBytes, seal(k, header.iv, headerBytes, packed)]), limits);
}

/** The X25519 shared secret; an all-zero one (a low-order point) is refused (RFC 9180 7.1.4). */
function sharedSecret(privateKey: KeyObject, publicKey: KeyObject): Buffer | null {
  let shared: Buffer;
  try { shared = diffieHellman({ privateKey, publicKey }); } catch { return null; }
  return shared.every((b) => b === 0) ? null : shared;
}
const kek3 = (shared: Buffer, epkDer: Buffer, keyId: string) => Buffer.from(hkdfSync("sha256", shared, epkDer, HKDF_INFO_V3 + keyId, 32));

/** Format 3: an automatic backup any one of several keys opens (the server's, a company's). */
export async function encodeMultiKeyBackup(payload: unknown, keys: PublicKeyInfo[], limits: Limits = {}): Promise<Buffer> {
  if (keys.length < 1 || keys.length > MAX_RECIPIENTS) throw new Error(`A backup is locked to 1 to ${MAX_RECIPIENTS} keys`);
  if (new Set(keys.map((k) => k.keyId)).size !== keys.length) throw new Error("A backup can't be locked to the same key twice");
  const dataKey = randomBytes(32);
  const recipients: Recipient3[] = keys.map((key) => {
    const spki = Buffer.from(key.publicKey, "base64");
    let recipient: KeyObject;
    try { recipient = createPublicKey({ key: spki, format: "der", type: "spki" }); } catch { throw new Error("The automatic backup key is damaged"); }
    if (recipient.asymmetricKeyType !== "x25519" || keyIdOf(spki) !== key.keyId || !isIso(key.keyCreatedAt)) throw new Error("The automatic backup key is damaged");
    const eph = generateKeyPairSync("x25519");
    const epkDer = eph.publicKey.export({ format: "der", type: "spki" });
    const shared = sharedSecret(eph.privateKey, recipient);
    if (!shared) throw new Error("The automatic backup key is damaged");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", kek3(shared, epkDer, key.keyId), iv);
    cipher.setAAD(Buffer.from(WRAP_AAD_V3 + key.keyId));
    const wrap = Buffer.concat([iv, cipher.update(dataKey), cipher.final(), cipher.getAuthTag()]);
    return { keyId: key.keyId, keyCreatedAt: key.keyCreatedAt, epk: epkDer.toString("base64"), wrap: wrap.toString("base64") };
  });
  const header: Header3 = { format: 3, kdf: "x25519-multi", iv: randomBytes(12).toString("base64"), recipients };
  const headerBytes = Buffer.from(JSON.stringify(header) + "\n");
  const packed = await pack(payload, limits);
  return capFile(Buffer.concat([Buffer.from(MAGIC), headerBytes, seal(dataKey, header.iv, headerBytes, packed)]), limits);
}

/** A new key pair: the public half for the database, the private half sealed in a key file. */
export async function createBackupKey(passphrase: string, opts: { N?: number; createdAt?: Date } = {}): Promise<{ publicKey: string; keyId: string; createdAt: string; keyFile: Buffer }> {
  if (passphrase.length < MIN_PASSPHRASE) throw tooShort();
  const pair = generateKeyPairSync("x25519");
  const spki = pair.publicKey.export({ format: "der", type: "spki" });
  const keyId = keyIdOf(spki);
  const createdAt = (opts.createdAt ?? new Date()).toISOString();
  const header: KeyHeader = { format: 1, ...newScryptHeader(opts.N ?? DEFAULT_N), keyId, createdAt };
  const headerBytes = Buffer.from(JSON.stringify(header) + "\n");
  const k = await scryptKey(passphrase, header);
  const pkcs8 = pair.privateKey.export({ format: "der", type: "pkcs8" });
  return { publicKey: spki.toString("base64"), keyId, createdAt, keyFile: Buffer.concat([Buffer.from(KEY_MAGIC), headerBytes, seal(k, header.iv, headerBytes, pkcs8)]) };
}

export function isKeyFile(buf: Buffer): boolean {
  return buf.length >= KEY_MAGIC.length && buf.subarray(0, KEY_MAGIC.length).toString("latin1") === KEY_MAGIC;
}

const KEY_DAMAGED = "Wrong passphrase, or the key file is damaged";

/** Open a key file with its passphrase. The private key lives only in this process's memory. */
export async function openKeyFile(buf: Buffer, passphrase: string): Promise<{ privateKey: KeyObject; keyId: string; createdAt: string }> {
  if (!isKeyFile(buf) || buf.length > MAX_KEY_FILE_BYTES) throw new BackupFileError("This is not a YoSched key file");
  const { header, headerBytes, body } = splitHeader<KeyHeader>(buf, KEY_MAGIC.length, KEY_DAMAGED);
  if (header.format !== 1 || !okScrypt(header) || !isKeyId(header.keyId) || !isIso(header.createdAt)) throw new BackupFileError(KEY_DAMAGED);
  const pkcs8 = unseal(await scryptKey(passphrase, header), header.iv, headerBytes, body, KEY_DAMAGED);
  let privateKey: KeyObject;
  try { privateKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" }); } catch { throw new BackupFileError(KEY_DAMAGED); }
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  if (privateKey.asymmetricKeyType !== "x25519" || keyIdOf(spki) !== header.keyId) throw new BackupFileError(KEY_DAMAGED);
  return { privateKey, keyId: header.keyId, createdAt: header.createdAt };
}

/** The public key id of an opened private key (to match it against the database's). */
export function keyIdOfPrivate(privateKey: KeyObject): string {
  return keyIdOf(createPublicKey(privateKey).export({ format: "der", type: "spki" }));
}

const DAMAGED = "Wrong passphrase, or the file is damaged";
const FILE_DAMAGED = "The backup file is damaged";

function splitHeader<H>(buf: Buffer, at: number, damaged: string): { header: H; headerBytes: Buffer; body: Buffer } {
  const end = buf.indexOf(0x0a, at);
  if (end < 0 || end - at > 4096) throw new BackupFileError(damaged);
  const headerBytes = buf.subarray(at, end + 1);
  let header: H;
  try { header = JSON.parse(headerBytes.toString("utf8")); } catch { throw new BackupFileError(damaged); }
  if (!header || typeof header !== "object") throw new BackupFileError(damaged);
  const body = buf.subarray(end + 1);
  if (body.length <= TAG_LEN) throw new BackupFileError(damaged);
  return { header, headerBytes, body };
}

function okRecipients(v: unknown): v is Recipient3[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_RECIPIENTS) return false;
  const ok = v.every((r) => r && typeof r === "object" && isKeyId(r.keyId) && isIso(r.keyCreatedAt)
    && typeof r.epk === "string" && r.epk.length <= 200 && typeof r.wrap === "string" && r.wrap.length <= 120);
  return ok && new Set(v.map((r) => r.keyId)).size === v.length;
}

function parseHeader(buf: Buffer): { header: Header1 | Header2 | Header3; headerBytes: Buffer; body: Buffer } {
  if (buf.length < MAGIC.length || buf.subarray(0, MAGIC.length).toString("latin1") !== MAGIC) {
    throw new BackupFileError("This is not a YoSched backup file");
  }
  const end = buf.indexOf(0x0a, MAGIC.length);
  if (end < 0 || end - MAGIC.length > 4096) throw new BackupFileError(DAMAGED);
  let peek: { format?: unknown };
  try { peek = JSON.parse(buf.subarray(MAGIC.length, end + 1).toString("utf8")); } catch { throw new BackupFileError(DAMAGED); }
  if (!peek || typeof peek.format !== "number") throw new BackupFileError(DAMAGED);
  if (peek.format > FORMAT) throw new BackupFileError("This backup was made by a newer YoSched. Update YoSched first, then restore it.");
  const parts = splitHeader<Header1 | Header2 | Header3>(buf, MAGIC.length, DAMAGED);
  const h = parts.header;
  if (h.format === 1 && okScrypt(h)) return parts;
  if (h.format === 2 && h.kdf === "x25519" && isKeyId(h.keyId) && isIso(h.keyCreatedAt)
    && typeof h.epk === "string" && h.epk.length <= 200 && typeof h.iv === "string") return parts;
  if (h.format === 3 && h.kdf === "x25519-multi" && typeof h.iv === "string" && okRecipients(h.recipients)) return parts;
  throw new BackupFileError(DAMAGED);
}

/** What a file needs to be opened, without opening it. */
export type BackupHeaderInfo =
  | { format: 1 }
  | { format: 2; keyId: string; keyCreatedAt: string }
  | { format: 3; recipients: { keyId: string; keyCreatedAt: string }[] };
export function readBackupHeader(buf: Buffer): BackupHeaderInfo {
  const { header } = parseHeader(buf);
  if (header.format === 1) return { format: 1 };
  if (header.format === 2) return { format: 2, keyId: header.keyId, keyCreatedAt: header.keyCreatedAt };
  return { format: 3, recipients: header.recipients.map((r) => ({ keyId: r.keyId, keyCreatedAt: r.keyCreatedAt })) };
}

function gunzipCapped(data: Buffer, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const gz = createGunzip();
    const chunks: Buffer[] = [];
    let total = 0;
    gz.on("data", (c: Buffer) => {
      total += c.length;
      if (total > max) { gz.destroy(); reject(new BackupFileError("The backup is too large to restore")); return; }
      chunks.push(c);
    });
    gz.on("end", () => resolve(Buffer.concat(chunks)));
    gz.on("error", () => reject(new BackupFileError(DAMAGED)));
    gz.end(data);
  });
}

const day = (iso: string) => iso.slice(0, 10);
const keyDays = (rs: { keyCreatedAt: string }[]) => rs.length === 1
  ? `the key made on ${day(rs[0].keyCreatedAt)}`
  : `one of the keys made on ${rs.slice(0, -1).map((r) => day(r.keyCreatedAt)).join(", ")} or ${day(rs[rs.length - 1].keyCreatedAt)}`;

/** Format 3: unwrap the data key with the recipient that matches the key file. */
async function openMultiKey(header: Header3, passphrase: string, keyFile: Buffer | null | undefined): Promise<Buffer> {
  if (!keyFile) {
    throw new BackupFileError(`This backup was made automatically and needs a key file: ${keyDays(header.recipients)}. Choose the key file, and enter that key's passphrase.`);
  }
  const key = await openKeyFile(keyFile, passphrase);
  const r = header.recipients.find((x) => x.keyId === key.keyId);
  if (!r) {
    throw new BackupFileError(`This key file doesn't fit this backup: the backup opens with ${keyDays(header.recipients)}, and this key file is the one made on ${day(key.createdAt)}.`);
  }
  const epkDer = Buffer.from(r.epk, "base64");
  const wrap = Buffer.from(r.wrap, "base64");
  if (wrap.length !== WRAP_LEN) throw new BackupFileError(FILE_DAMAGED);
  let epk: KeyObject;
  try { epk = createPublicKey({ key: epkDer, format: "der", type: "spki" }); } catch { throw new BackupFileError(FILE_DAMAGED); }
  if (epk.asymmetricKeyType !== "x25519") throw new BackupFileError(FILE_DAMAGED);
  const shared = sharedSecret(key.privateKey, epk);
  if (!shared) throw new BackupFileError(FILE_DAMAGED);
  try {
    const decipher = createDecipheriv("aes-256-gcm", kek3(shared, epkDer, r.keyId), wrap.subarray(0, 12));
    decipher.setAAD(Buffer.from(WRAP_AAD_V3 + r.keyId));
    decipher.setAuthTag(wrap.subarray(12 + 32));
    const dataKey = Buffer.concat([decipher.update(wrap.subarray(12, 12 + 32)), decipher.final()]);
    if (dataKey.length !== 32) throw new Error("bad data key");
    return dataKey;
  } catch {
    throw new BackupFileError(FILE_DAMAGED);
  }
}

/** Open a backup: format 1 with its passphrase; formats 2 and 3 with a key file + that file's passphrase. */
export async function decodeBackup(buf: Buffer, passphrase: string, opts: { maxUnpackedBytes?: number; keyFile?: Buffer | null } = {}): Promise<unknown> {
  const { header, headerBytes, body } = parseHeader(buf);
  let packed: Buffer;
  if (header.format === 1) {
    packed = unseal(await scryptKey(passphrase, header), header.iv, headerBytes, body, DAMAGED);
  } else if (header.format === 3) {
    packed = unseal(await openMultiKey(header, passphrase, opts.keyFile), header.iv, headerBytes, body, FILE_DAMAGED);
  } else {
    if (!opts.keyFile) {
      throw new BackupFileError(`This backup was made automatically and needs its key file too: the key made on ${day(header.keyCreatedAt)}. Choose the key file, and enter that key's passphrase.`);
    }
    const key = await openKeyFile(opts.keyFile, passphrase);
    if (key.keyId !== header.keyId) {
      throw new BackupFileError(`This key file doesn't fit this backup: the backup needs the key made on ${day(header.keyCreatedAt)}, and this key file is the one made on ${day(key.createdAt)}.`);
    }
    let epk: KeyObject;
    try { epk = createPublicKey({ key: Buffer.from(header.epk, "base64"), format: "der", type: "spki" }); } catch { throw new BackupFileError(FILE_DAMAGED); }
    if (epk.asymmetricKeyType !== "x25519") throw new BackupFileError(FILE_DAMAGED);
    let shared: Buffer;
    try { shared = diffieHellman({ privateKey: key.privateKey, publicKey: epk }); } catch { throw new BackupFileError(FILE_DAMAGED); }
    packed = unseal(aesKey(shared, Buffer.from(header.epk, "base64")), header.iv, headerBytes, body, FILE_DAMAGED);
  }
  const json = await gunzipCapped(packed, opts.maxUnpackedBytes ?? MAX_UNPACKED_BYTES);
  try { return JSON.parse(json.toString("utf8")); } catch { throw new BackupFileError(DAMAGED); }
}
