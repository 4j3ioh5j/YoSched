import { describe, it, expect, vi, afterEach } from "vitest";
import { generateSync, verifySync } from "otplib";
import { withFrozenClock } from "./fixtures/frozen-clock";

// Card #1012: tests that sign in with a code made by otplib flaked when a 30 s TOTP step ended between
// making the code and the server checking it (auth.ts verifySync, no epoch tolerance). withFrozenClock
// freezes Date (only Date: timers, the database and bcrypt keep running) for both steps.
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const STEP_MS = 30_000;
const boundaryMs = () => (Math.floor(Date.now() / STEP_MS) + 1) * STEP_MS;
const realWait = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterEach(() => { vi.useRealTimers(); });

describe("withFrozenClock", () => {
  it("the flake: a code made 1 ms before a step ends is refused when checked after it", async () => {
    const at = boundaryMs() - 1;
    vi.useFakeTimers({ toFake: ["Date"], now: at, shouldAdvanceTime: true });
    const code = generateSync({ secret: SECRET });
    await realWait(25);
    expect(Date.now()).toBeGreaterThanOrEqual(at + 1);
    expect(verifySync({ token: code, secret: SECRET }).valid).toBe(false);
  });

  it("frozen: the same boundary, the code is still accepted after real time passes", async () => {
    const at = boundaryMs() - 1;
    const valid = await withFrozenClock(async () => {
      const code = generateSync({ secret: SECRET });
      await realWait(25);
      return verifySync({ token: code, secret: SECRET }).valid;
    }, at);
    expect(valid).toBe(true);
  });

  it("freezes only Date: real timers still fire inside", async () => {
    const fired = await withFrozenClock(() => new Promise<boolean>((r) => setTimeout(() => r(true), 5)));
    expect(fired).toBe(true);
  });

  it("defaults to the current time and gives the real clock back, also when the body throws", async () => {
    const before = Date.now();
    const seen = await withFrozenClock(async () => Date.now());
    expect(seen).toBeGreaterThanOrEqual(before);
    expect(seen - before).toBeLessThan(5_000);
    await expect(withFrozenClock(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    const a = Date.now();
    await realWait(15);
    expect(Date.now()).toBeGreaterThan(a);
    expect(vi.isFakeTimers()).toBe(false);
  });

  it("every test that signs in with a generated code does it inside withFrozenClock", async () => {
    const { execSync } = await import("node:child_process");
    // This file is left out (its own command names the call), and only real calls ("await totpNow(") count.
    const out = execSync(`git grep -n "await totpNow" -- 'src/**/__tests__/*' ':!src/lib/__tests__/totp-frozen-clock-1012.test.ts'`, { encoding: "utf8" });
    const calls = out.split("\n").filter((l) => /await totpNow\(/.test(l));
    expect(calls.length).toBeGreaterThanOrEqual(6);
    for (const l of calls) expect(l).toMatch(/withFrozenClock\(/);
  });
});
