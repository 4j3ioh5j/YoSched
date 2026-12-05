"use client";

import { useEffect, useRef, useState } from "react";
import { BASE_PATH } from "@/lib/base-path";
import { submitScheduleForm } from "@/lib/schedule-admin-client";

// Card #719: the requests the companies, company and schedule pages make (moved unchanged from the
// card #612 manage-access page). One request at a time; after a change the page reloads from the
// server, so what it shows is always the saved state.

export type DirRequest = ReturnType<typeof useDirRequest>;

export function useDirRequest() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function post(path: string, body: Record<string, unknown>, reload = true, method: "POST" | "PATCH" | "DELETE" = "POST"): Promise<Record<string, unknown> | null> {
    if (busy) return null;
    setBusy(true); setError(null);
    try {
      const res = await fetch(`${BASE_PATH}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const json = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!mounted.current) return null;
      if (!res.ok) { setError(typeof json.error === "string" ? json.error : "That didn't work. Try again."); return null; }
      if (reload) window.location.reload();
      return json;
    } catch {
      if (mounted.current) setError("The server couldn't be reached. Try again.");
      return null;
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  /** Card #719 2a: a request whose answer belongs to the box or row that sent it. It never sets the
   *  page's shared error: the caller shows `error` there, only if that box or row is still the one
   *  open. null = another request is running, or the page went away. On success the page stays busy
   *  (the caller leaves or reloads the page), so nothing can be sent twice meanwhile. */
  async function send(path: string, body: Record<string, unknown>, method: "POST" | "DELETE"):
    Promise<{ ok: true; json: Record<string, unknown> } | { ok: false; error: string } | null> {
    if (busy) return null;
    setBusy(true); setError(null);
    let ok = false;
    try {
      const res = await fetch(`${BASE_PATH}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const json = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!mounted.current) return null;
      if (!res.ok) return { ok: false, error: typeof json.error === "string" ? json.error : "That didn't work. Try again." };
      ok = true;
      return { ok: true, json };
    } catch {
      return mounted.current ? { ok: false, error: "The server couldn't be reached. Try again." } : null;
    } finally {
      if (mounted.current && !ok) setBusy(false);
    }
  }

  async function upload(path: string, body: FormData): Promise<Record<string, unknown> | null> {
    if (busy) return null;
    setBusy(true); setError(null);
    try {
      const res = await fetch(`${BASE_PATH}${path}`, { method: "POST", body });
      const json = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!mounted.current) return null;
      if (!res.ok) { setError(typeof json.error === "string" ? json.error : "That didn't work. Try again."); return null; }
      return json;
    } catch {
      if (mounted.current) setError("The server couldn't be reached. Try again.");
      return null;
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  /** Download a package (a schedule's, or a whole company's) after the passphrase was typed twice. */
  async function download(path: string, body: Record<string, unknown>, f: FormData, fallbackName: string) {
    const passphrase = String(f.get("passphrase") ?? "");
    if (passphrase !== String(f.get("again") ?? "")) { setError("The two passphrases are not the same."); return; }
    if (busy) return;
    setBusy(true); setError(null);
    try {
      const res = await fetch(`${BASE_PATH}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, passphrase }) });
      if (!mounted.current) return;
      if (!res.ok) { const j = await res.json().catch(() => ({})) as { error?: unknown }; if (mounted.current) setError(typeof j.error === "string" ? j.error : "That didn't work. Try again."); return; }
      const blob = await res.blob();
      if (!mounted.current) return;
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? fallbackName;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob); a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    } catch {
      if (mounted.current) setError("The server couldn't be reached. Try again.");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  /** Card #612 S3b: make or copy a schedule; success loads the new schedule (the page stays busy). */
  async function makeSchedule(form: Parameters<typeof submitScheduleForm>[1]) {
    if (busy) return;
    setBusy(true); setError(null);
    const r = await submitScheduleForm(BASE_PATH, form, (u, i) => fetch(u, i));
    if (!mounted.current) return; // the page went away: nothing to show
    if (r.ok) { window.location.href = r.href; return; }
    setError(r.error); setBusy(false);
  }

  return { busy, error, setError, post, send, upload, download, makeSchedule, mounted };
}

export const formOf = (e: React.FormEvent<HTMLFormElement>) => { e.preventDefault(); return new FormData(e.currentTarget); };
export const SLUG_PATTERN = "[a-z0-9][a-z0-9-]*";
