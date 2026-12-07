// Card #335: which lock a chosen backup file needs, read in the browser from its first line and
// header (the same layout as src/lib/backup/format.ts; nothing is decrypted). Only a guide for
// what to ask for: the server still checks the file on "Check file" and "Restore".

const MAGIC = "YOSCHED-BACKUP\n";
/** The magic line plus the longest header the server accepts (4096) and its newline. */
export const HEAD_BYTES = MAGIC.length + 4096 + 1;

export type BackupKind =
  | { kind: "manual" }
  | { kind: "automatic"; keyId: string; keyCreatedAt: string }
  /** Card #796: format 3, any one of these keys opens it (the server's, a company's). */
  | { kind: "automatic-multi"; keys: { keyId: string; keyCreatedAt: string }[] }
  | { kind: "unknown" };

const okKey = (keyId: unknown, at: unknown) => typeof keyId === "string" && /^[0-9a-f]{16}$/.test(keyId)
  && typeof at === "string" && at.length <= 40 && !Number.isNaN(Date.parse(at));

export function backupKindOf(head: Uint8Array): BackupKind {
  const unknown: BackupKind = { kind: "unknown" };
  const text = new TextDecoder("utf-8", { fatal: false }).decode(head.subarray(0, HEAD_BYTES));
  if (!text.startsWith(MAGIC)) return unknown;
  const end = text.indexOf("\n", MAGIC.length);
  if (end < 0) return unknown;
  let h: { format?: unknown; keyId?: unknown; keyCreatedAt?: unknown; recipients?: unknown };
  try { h = JSON.parse(text.slice(MAGIC.length, end)); } catch { return unknown; }
  if (!h || typeof h !== "object") return unknown;
  if (h.format === 1) return { kind: "manual" };
  if (h.format === 2 && typeof h.keyId === "string" && /^[0-9a-f]{16}$/.test(h.keyId)
    && typeof h.keyCreatedAt === "string" && h.keyCreatedAt.length <= 40 && !Number.isNaN(Date.parse(h.keyCreatedAt))) {
    return { kind: "automatic", keyId: h.keyId, keyCreatedAt: h.keyCreatedAt };
  }
  if (h.format === 3 && Array.isArray(h.recipients) && h.recipients.length >= 1 && h.recipients.length <= 4) {
    const keys = (h.recipients as { keyId?: unknown; keyCreatedAt?: unknown }[]).map((r) => (r && okKey(r.keyId, r.keyCreatedAt) ? { keyId: r.keyId as string, keyCreatedAt: r.keyCreatedAt as string } : null));
    if (keys.every((k) => k) && new Set(keys.map((k) => k!.keyId)).size === keys.length) return { kind: "automatic-multi", keys: keys as { keyId: string; keyCreatedAt: string }[] };
  }
  return unknown;
}

export type RestoreGuide = { text: string; needsKey: boolean; askPass: boolean; passPlaceholder: string };

/** What to tell the person and which boxes to show, for the chosen file (null = none yet). */
export function restoreGuide(kind: BackupKind | null, day: (iso: string) => string): RestoreGuide {
  if (!kind) return { text: "Choose the backup file first. The page then tells you what it needs.", needsKey: false, askPass: false, passPlaceholder: "" };
  if (kind.kind === "manual") {
    return {
      text: "This is a manual backup (one you downloaded). Enter the passphrase you chose when you downloaded it. No key file is needed.",
      needsKey: false, askPass: true, passPlaceholder: "The passphrase you chose when you downloaded it",
    };
  }
  if (kind.kind === "automatic") {
    return {
      text: `This is an automatic backup. It opens with the key made on ${day(kind.keyCreatedAt)} (${kind.keyId}): choose that key file, and enter the key's passphrase (the one you chose when you made the key).`,
      needsKey: true, askPass: true, passPlaceholder: "The key's passphrase",
    };
  }
  if (kind.kind === "automatic-multi") {
    const named = kind.keys.map((k) => `the key made on ${day(k.keyCreatedAt)} (${k.keyId})`);
    const which = named.length === 1 ? `It opens with ${named[0]}` : `Any one of these keys opens it: ${named.slice(0, -1).join(", ")} or ${named[named.length - 1]}`;
    return {
      text: `This is an automatic backup. ${which}: choose ${named.length === 1 ? "that key file" : "one of those key files"}, and enter that key's passphrase (the one chosen when the key was made).`,
      needsKey: true, askPass: true, passPlaceholder: "The key's passphrase",
    };
  }
  return {
    text: "This file doesn't look like a YoSched backup. Check that you chose the right file (a backup ends in .yosched-backup).",
    needsKey: false, askPass: true, passPlaceholder: "Passphrase",
  };
}
