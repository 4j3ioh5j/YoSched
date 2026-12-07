// Card #753 E2 (review r1 C1): a whole-server run checks its caller ONCE, under the restore fence and the
// provisioning lock, before anything is written; its own sign-ins step then ends every session (the caller's
// too). The steps after it carry this value instead of the caller's session. Only the whole-server run and the
// one-step first run issue one (src/lib/backup/server-restore.ts, service.ts); a value not issued here is refused.

export type RunAuthority = Readonly<{ kind: "run-authority"; by: string | null; name: string }>;

// On globalThis: Next.js may load this module more than once (card 266 lesson); every copy shares one registry.
const g = globalThis as unknown as { __yoschedRunAuthorities?: WeakSet<object> };
const issued = g.__yoschedRunAuthorities ?? (g.__yoschedRunAuthorities = new WeakSet<object>());

export function issueRunAuthority(by: string | null, name: string): RunAuthority {
  const a: RunAuthority = Object.freeze({ kind: "run-authority", by, name });
  issued.add(a);
  return a;
}

export function isRunAuthority(a: unknown): a is RunAuthority {
  return !!a && typeof a === "object" && issued.has(a);
}
