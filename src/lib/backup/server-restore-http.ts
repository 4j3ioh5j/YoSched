import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { readUpload, refusal } from "@/app/api/backup/http";
import { ServerRestoreError, ServerRunError } from "./server-restore";
import type { ActorClaims } from "@/lib/directory/dir-write";
import type { ErasedChoice } from "@/lib/directory/company-restore";

// Card #753 E1: what the server file's routes share. Server Admin only, decided from the session BEFORE the body
// is read; then the body with the restore's byte cap (readUpload: file, optional key file, passphrase).

export type ServerUpload = { actor: ActorClaims; bytes: Buffer; passphrase: string; keyFile: Buffer | null; form: FormData };

export async function serverUpload(req: Request): Promise<ServerUpload | NextResponse> {
  const r = await getDirectorySession();
  if (r.error) return r.error;
  if (!r.isServerAdmin || !r.actor) return NextResponse.json({ error: "Only a server administrator can restore from a server backup" }, { status: 403 });
  const up = await readUpload(req);
  if (up instanceof NextResponse) return up;
  return { actor: r.actor, bytes: up.bytes, passphrase: up.passphrase, keyFile: up.keyFile, form: up.form };
}

const ID = /^[a-z0-9]{1,64}$/;
export const idField = (form: FormData, name: string): string | null => { const v = form.get(name); return typeof v === "string" && ID.test(v) ? v : null; };

/** The erased-schedule choices of a company part (as the company restore's form sends them). */
export function choicesField(form: FormData): Record<string, ErasedChoice> | null {
  const raw = form.get("choices");
  if (raw === null || raw === "") return {};
  if (typeof raw !== "string") return null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const out: Record<string, ErasedChoice> = {};
    for (const [k, c] of Object.entries(v as Record<string, unknown>)) {
      if (!ID.test(k) || !c || typeof c !== "object") return null;
      const o = c as Record<string, unknown>;
      if (o.leave === true) out[k] = { leave: true };
      else if (typeof o.slug === "string" && o.slug.length <= 100) out[k] = { slug: o.slug.trim() };
      else return null;
    }
    return out;
  } catch { return null; }
}

/** A refusal the page can show; anything else is rethrown (the route wrapper maps a busy gate, an ended session
 *  and a lost role). */
export async function serverRestoreRefusal(e: unknown): Promise<NextResponse> {
  if (e instanceof ServerRestoreError) return NextResponse.json({ error: e.message }, { status: e.status });
  // Card #753 E2: a whole-server run that stopped after it started writing names the copy that puts it back.
  if (e instanceof ServerRunError) return NextResponse.json({ error: e.message, safetyFile: e.safetyFile }, { status: 500 });
  const { ImportLoginTakenError } = await import("@/lib/directory/company-package");
  const { CompanySlugTakenError } = await import("@/lib/directory/company-admin");
  if (e instanceof ImportLoginTakenError || e instanceof CompanySlugTakenError) return NextResponse.json({ error: e.message }, { status: 409 });
  const { CompanyRestoreError, CompanyRestorePartialError } = await import("@/lib/directory/company-restore");
  const { NotCompanyAdminError } = await import("@/lib/directory/company-admin");
  if (e instanceof CompanyRestorePartialError) return NextResponse.json({ error: e.message, restored: e.restored, failed: e.failed, safetyFile: e.safetyFile }, { status: 500 });
  if (e instanceof CompanyRestoreError) return NextResponse.json({ error: e.message }, { status: e.status });
  if (e instanceof NotCompanyAdminError) return NextResponse.json({ error: e.message }, { status: 403 });
  return refusal(e);
}
