import { ScheduleRestoreError } from "@/lib/directory/schedule-restore";
import { NextResponse } from "next/server";
import { BackupConflictError, BackupFileError, MAX_KEY_FILE_BYTES } from "@/lib/backup/format";
import { AutoConflictError, AutoOffError } from "@/lib/backup/auto-service";
import { MAX_UPLOAD_BYTES, NotEmptyError } from "@/lib/backup/service";

// Card #314: shared request parsing and error mapping for the backup routes.

/** Room for the form's own fields and boundaries around the file. */
export const FORM_OVERHEAD = 64 * 1024;
const tooLarge = () => NextResponse.json({ error: "The file is too large" }, { status: 413 });

/** The whole request body, or null as soon as it passes `limit` bytes (the rest is never read:
 *  the stream is cancelled). A missing or false Content-Length can't get past this. */
export async function readCapped(req: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) { await reader.cancel().catch(() => {}); return null; } // already refusing
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

/** Card #796 S4: the most a small settings request's JSON body may hold. */
export const MAX_SMALL_JSON_BYTES = 4096;

/** Card #796 S4: a small JSON object body, read only after the caller is allowed (call it after the authority
 *  check), capped before it is copied: a declared or actual size over `limit` is 413. Not an object: {}. */
export async function readSmallJson(req: Request, limit = MAX_SMALL_JSON_BYTES): Promise<Record<string, unknown> | NextResponse> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  const big = () => NextResponse.json({ error: "The request is too large" }, { status: 413 });
  if (Number.isFinite(declared) && declared > limit) return big();
  const raw = await readCapped(req, limit);
  if (raw === null) return big();
  let b: unknown = null;
  try { b = JSON.parse(new TextDecoder().decode(raw)); } catch { b = null; }
  return b && typeof b === "object" && !Array.isArray(b) ? b as Record<string, unknown> : {};
}

/** Card #315: a key file, if one was attached (automatic backups need it). Card #796: company restore too. */
export async function optionalKeyFile(form: FormData): Promise<Buffer | null | NextResponse> {
  const k = form.get("keyfile");
  if (!(k instanceof Blob) || k.size === 0) return null;
  if (k.size > MAX_KEY_FILE_BYTES) return NextResponse.json({ error: "That isn't a YoSched key file (it is too large)" }, { status: 400 });
  return Buffer.from(await k.arrayBuffer());
}

export async function readUpload(req: Request): Promise<{ bytes: Buffer; passphrase: string; keyFile: Buffer | null; form: FormData } | NextResponse> {
  const limit = MAX_UPLOAD_BYTES + MAX_KEY_FILE_BYTES + FORM_OVERHEAD;
  if (Number(req.headers.get("content-length") ?? "0") > limit) return tooLarge();
  const body = await readCapped(req, limit);
  if (body === null) return tooLarge();
  let form: FormData;
  try {
    form = await new Response(body, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
  } catch { return NextResponse.json({ error: "Choose a backup file" }, { status: 400 }); }
  const file = form.get("file");
  const passphrase = form.get("passphrase");
  if (!(file instanceof Blob) || typeof passphrase !== "string" || !passphrase) {
    return NextResponse.json({ error: "Choose a backup file and enter its passphrase" }, { status: 400 });
  }
  if (file.size > MAX_UPLOAD_BYTES) return tooLarge();
  const keyFile = await optionalKeyFile(form);
  if (keyFile instanceof NextResponse) return keyFile;
  return { bytes: Buffer.from(await file.arrayBuffer()), passphrase, keyFile, form };
}

/** A refusal the person can act on → 4xx with its sentence; anything else is rethrown. */
export function refusal(e: unknown): NextResponse {
  if (e instanceof ScheduleRestoreError) return NextResponse.json({ error: e.message }, { status: e.status }); // card #753 F
  if (e instanceof BackupConflictError) return NextResponse.json({ error: e.message }, { status: 409 });
  if (e instanceof BackupFileError) return NextResponse.json({ error: e.message }, { status: 422 });
  if (e instanceof NotEmptyError) return NextResponse.json({ error: e.message }, { status: 409 });
  if (e instanceof AutoConflictError) return NextResponse.json({ error: e.message }, { status: 409 });
  if (e instanceof AutoOffError) return NextResponse.json({ error: e.message }, { status: 403 }); // card #796 S5
  throw e;
}
