import { WAITING_FOR_SERVER_KEY, autoDue, autoFileName, planPrune, type AutoSettings, type AutoStatus } from "./auto";
import { BackupFileError, type PublicKeyInfo } from "./format";
import { GateBusyError, GateDrainTimeoutError } from "../write-gate";

// Card #315: the automatic backup job and its scheduler. Pure over injected dependencies
// (src/lib/backup/auto-service.ts wires them to the database and the backup folder).
//
// Order (state before side effect; nothing published that a restore would refuse):
//   take the gate exclusively → reread settings + status (the key comes ONLY from this read) →
//   not due: stop → record the attempt → build + validate → encode (restore limits) →
//   write the file whole → record the success → prune old automatic files.
// Any failure before the write leaves no file and prunes nothing.

/** zone: the Settings time zone (card #320), read with the settings; the backup time is a wall clock in it.
 *  keys (card #796 S2): a schedule's job is handed the keys its file is locked to (the server's, then its
 *  company's), read with the settings under the gate; none means there is no server key yet. Left out, the job
 *  locks with the settings' own key (the server's job). */
export type AutoState = { settings: AutoSettings; status: AutoStatus; zone: string; keys?: PublicKeyInfo[] };
const isDue = (at: Date, s: AutoState) => autoDue(at, s.settings, s.status, s.zone, { ownKey: s.keys === undefined });
export type JobDeps = {
  now(): Date;
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
  readState(): Promise<AutoState>;
  recordAttempt(at: Date): Promise<void>;
  buildPayload(): Promise<unknown>;
  /** Card #796 S2: every key the file is locked to (one or more). */
  encode(payload: unknown, keys: PublicKeyInfo[]): Promise<Buffer>;
  write(name: string, bytes: Buffer): Promise<void>;
  recordSuccess(at: Date): Promise<void>;
  recordFailure(at: Date, error: string): Promise<void>;
  /** Card #316: a try the busy gate kept out. Records the attempt and the error (outside the job's gate). */
  recordBusy(at: Date, error: string): Promise<void>;
  list(): Promise<string[]>;
  remove(names: string[]): Promise<void>;
  cleanPartials(): Promise<void>;
  log(msg: string): void;
};
/** Card #316: shown in Settings when busy saves kept the automatic backup from starting. */
export const BUSY_REASON = "YoSched was too busy with other saves to start it. It will try again in an hour.";

export type RunResult = "ok" | "not-due" | "failed" | "busy";

function reason(e: unknown): string {
  if (e instanceof BackupFileError) return e.message;
  const code = (e as NodeJS.ErrnoException | null)?.code;
  if (code && /^E[A-Z]+$/.test(code)) return `the backup folder can't be written (${code})`;
  const msg = e instanceof Error ? e.message : String(e);
  return msg.slice(0, 300);
}

/** One run. Call only via autoTick (single flight) or a test. */
export async function runAutoBackup(deps: JobDeps): Promise<RunResult> {
  return deps.exclusive(async () => {
    const at = deps.now();
    const state = await deps.readState();
    const { settings } = state;
    if (!isDue(at, state)) return "not-due";
    await deps.recordAttempt(at);
    try {
      const keys: PublicKeyInfo[] = state.keys
        ?? [{ publicKey: settings.publicKey!, keyId: settings.keyId!, keyCreatedAt: (settings.keyCreatedAt ?? at).toISOString() }];
      if (!keys.length) throw new BackupFileError(WAITING_FOR_SERVER_KEY); // nothing built, nothing written
      const bytes = await deps.encode(await deps.buildPayload(), keys);
      await deps.cleanPartials();
      await deps.write(autoFileName(at), bytes);
      await deps.recordSuccess(at);
    } catch (e) {
      const why = reason(e);
      deps.log(`[backup] automatic backup failed: ${why}`);
      await deps.recordFailure(at, why);
      return "failed";
    }
    try {
      const old = planPrune(await deps.list(), settings, autoFileName(at));
      if (old.length) await deps.remove(old);
    } catch (e) {
      const why = `the backup was made, but older automatic backups couldn't be removed (${reason(e)})`;
      deps.log(`[backup] ${why}`);
      await deps.recordFailure(at, why);
    }
    deps.log(`[backup] automatic backup written: ${autoFileName(at)}`);
    return "ok";
  });
}

// One scheduler per process: Next.js loads separate module copies for instrumentation and routes
// (card 266 lesson), so the state lives on globalThis.
// Card #612: one run at a time PER SCHEDULE (keyed by schedule id).
type SchedulerState = { running: Map<string, Promise<RunResult>>; timers: ReturnType<typeof setTimeout>[]; started: boolean };
const KEY = Symbol.for("yosched.autoBackup");
export function schedulerState(): SchedulerState {
  const g = globalThis as unknown as Record<symbol, SchedulerState | undefined>;
  const st = (g[KEY] ??= { running: new Map(), timers: [], started: false });
  if (!(st.running instanceof Map)) st.running = new Map(); // a state left by an older module copy
  return st;
}

/** A cheap check outside the gate; only a due run takes it. One run at a time per schedule. */
export async function autoTick(deps: JobDeps, scheduleKey = "default"): Promise<RunResult> {
  const st = schedulerState();
  if (st.running.has(scheduleKey)) return "busy";
  const run = (async (): Promise<RunResult> => {
    try {
      const state = await deps.readState(); // read first, then the clock (as before S2)
      if (!isDue(deps.now(), state)) return "not-due";
      return await runAutoBackup(deps);
    } catch (e) {
      if (e instanceof GateBusyError || e instanceof GateDrainTimeoutError) {
        // Card #316: busy saves kept the backup out. Record it like any failure (shown in Settings,
        // the usual hour before the next try). If even that can't be written, the log keeps it.
        deps.log(`[backup] automatic backup could not start: ${reason(e)}`);
        try { await deps.recordBusy(deps.now(), BUSY_REASON); } catch (e2) { deps.log(`[backup] could not record the busy try: ${reason(e2)}`); }
        return "failed";
      }
      // The database unreachable or similar: nothing could be recorded. The next tick tries again.
      deps.log(`[backup] automatic backup check failed: ${reason(e)}`);
      return "failed";
    }
  })();
  st.running.set(scheduleKey, run);
  try { return await run; } finally { st.running.delete(scheduleKey); }
}

export const FIRST_TICK_MS = 60_000;
export const TICK_MS = 10 * 60_000;

/** Start the scheduler once per process. Returns false if it was already running. */
export function startAutoBackup(makeDeps: () => JobDeps, opts: { firstMs?: number; everyMs?: number } = {}): boolean {
  return startAutoBackupLoop(async () => { await autoTick(makeDeps()); }, opts);
}

/** Card #612: start the timers with any tick (the real one visits every ready schedule). */
export function startAutoBackupLoop(run: () => Promise<void>, opts: { firstMs?: number; everyMs?: number } = {}): boolean {
  const st = schedulerState();
  if (st.started) return false;
  st.started = true;
  const tick = () => { run().catch((e) => console.log(`[backup] automatic backup tick failed: ${reason(e)}`)); };
  const first = setTimeout(tick, opts.firstMs ?? FIRST_TICK_MS);
  const every = setInterval(tick, opts.everyMs ?? TICK_MS);
  first.unref?.(); every.unref?.();
  st.timers.push(first, every);
  return true;
}

/** Tests only. */
export function stopAutoBackup(): void {
  const st = schedulerState();
  for (const t of st.timers) { clearTimeout(t); clearInterval(t); }
  st.timers = []; st.started = false; st.running = new Map();
}
