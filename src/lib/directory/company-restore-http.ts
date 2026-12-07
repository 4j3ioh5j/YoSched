import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { FORM_OVERHEAD, optionalKeyFile, readCapped, refusal } from "@/app/api/backup/http";
import { MAX_KEY_FILE_BYTES } from "@/lib/backup/format";
import { MAX_UPLOAD_BYTES } from "@/lib/backup/service";
import { NotCompanyAdminError } from "./company-admin";
import { CompanyRestoreError, CompanyRestorePartialError, mayRestoreCompany, readCompanySafety, type ErasedChoice } from "./company-restore";
import type { ActorClaims } from "./dir-write";

// Card #753 slice D2: what the company restore routes share. Authority is decided from the session and the
// company named in the address, BEFORE the body is read; then the body is read with the restore's byte cap.

export type RestoreRequest = { companyId: string; actor: ActorClaims; bytes: Buffer; passphrase: string; keyFile: Buffer | null; choices: Record<string, ErasedChoice>; keepName?: string };

/** The signed-in person, who must be a Server Admin or an administrator of the company (?companyId=). */
export async function restoreAuthority(req: Request): Promise<{ companyId: string; actor: ActorClaims } | NextResponse> {
  const r = await getDirectorySession();
  if (r.error) return r.error;
  const companyId = new URL(req.url).searchParams.get("companyId") ?? "";
  if (!/^[a-z0-9]{1,64}$/.test(companyId)) return NextResponse.json({ error: "Choose a company." }, { status: 400 });
  if (!(await mayRestoreCompany(r.actor.loginId, companyId))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  return { companyId, actor: r.actor };
}

function parseChoices(raw: FormDataEntryValue | null): Record<string, ErasedChoice> | null {
  if (raw === null || raw === "") return {};
  if (typeof raw !== "string") return null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const out: Record<string, ErasedChoice> = {};
    for (const [k, c] of Object.entries(v as Record<string, unknown>)) {
      if (!/^[a-z0-9]{1,64}$/.test(k) || !c || typeof c !== "object") return null;
      const o = c as Record<string, unknown>;
      if (o.leave === true) out[k] = { leave: true };
      else if (typeof o.slug === "string" && o.slug.length <= 100) out[k] = { slug: o.slug.trim() };
      else return null;
    }
    return out;
  } catch { return null; }
}

/** The authority, then the form: a file (or, with `saved`, one of the company's listed safety copies), its
 *  passphrase, the key file for an automatic file (card #796), and the choices for erased schedules. */
export async function readRestoreRequest(req: Request): Promise<RestoreRequest | NextResponse> {
  const who = await restoreAuthority(req);
  if (who instanceof NextResponse) return who;
  const limit = MAX_UPLOAD_BYTES + MAX_KEY_FILE_BYTES + FORM_OVERHEAD;
  if (Number(req.headers.get("content-length") ?? "0") > limit) return NextResponse.json({ error: "The file is too large" }, { status: 413 });
  const body = await readCapped(req, limit);
  if (body === null) return NextResponse.json({ error: "The file is too large" }, { status: 413 });
  let form: FormData;
  try {
    form = await new Response(body, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
  } catch { return NextResponse.json({ error: "Choose a backup file" }, { status: 400 }); }
  const passphrase = form.get("passphrase");
  const choices = parseChoices(form.get("choices"));
  if (choices === null) return NextResponse.json({ error: "The choices for erased schedules are not readable. Reload the page." }, { status: 400 });
  const saved = form.get("saved");
  const file = form.get("file");
  if (typeof passphrase !== "string" || !passphrase || (typeof saved !== "string" && !(file instanceof Blob))) {
    return NextResponse.json({ error: "Choose a backup file and enter its passphrase" }, { status: 400 });
  }
  if (typeof saved === "string" && saved) {
    try {
      return { ...who, bytes: await readCompanySafety(who.companyId, saved), passphrase, keyFile: null, choices, keepName: saved }; // a safety copy is passphrase-locked
    } catch (e) {
      if (e instanceof CompanyRestoreError) return NextResponse.json({ error: e.message }, { status: e.status });
      throw e;
    }
  }
  if (!(file instanceof Blob)) return NextResponse.json({ error: "Choose a backup file" }, { status: 400 });
  if (file.size > MAX_UPLOAD_BYTES) return NextResponse.json({ error: "The file is too large" }, { status: 413 });
  const keyFile = await optionalKeyFile(form);
  if (keyFile instanceof NextResponse) return keyFile;
  return { ...who, bytes: Buffer.from(await file.arrayBuffer()), passphrase, keyFile, choices };
}

/** A refusal the page can show, with its status; anything else is rethrown (the route wrapper maps a busy
 *  gate, an ended session, a lost role and a deleted company). */
export function restoreRefusal(e: unknown): NextResponse {
  if (e instanceof CompanyRestorePartialError) {
    return NextResponse.json({ error: e.message, restored: e.restored, failed: e.failed, safetyFile: e.safetyFile }, { status: 500 });
  }
  if (e instanceof CompanyRestoreError) return NextResponse.json({ error: e.message }, { status: e.status });
  if (e instanceof NotCompanyAdminError) return NextResponse.json({ error: e.message }, { status: 403 });
  return refusal(e);
}
