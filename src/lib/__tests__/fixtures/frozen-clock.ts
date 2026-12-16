import { vi } from "vitest";

/**
 * Card #1012: runs `fn` with Date frozen at `now` (default: the current time), then gives the real
 * clock back, also when `fn` throws. Only Date is faked: timers, the database and bcrypt keep running.
 * Use it around "make a TOTP code, then sign in with it": otplib and auth.ts both read Date.now(), so
 * both land in the same 30 s step and a step boundary between them can no longer fail (or pass) a test.
 */
export async function withFrozenClock<T>(fn: () => Promise<T>, now: number = Date.now()): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"], now });
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}
