// Card #1040: the whole suite runs inside a 4G memory cap (devbox-run-capped, in deploy.sh and the test shims). vitest's
// default of one fork per CPU but one (15 on the dev host) reached the cap within 33 s: each fork holds ~200 MB, and every
// real-database file starts its own Postgres. The worker count is fixed in the config, whatever the host's CPU count.
import { describe, expect, it } from "vitest";
import config from "../../../vitest.config";

describe("vitest worker count (card #1040)", () => {
  it("is a fixed small number, not the CPU count", () => {
    const n = (config as { test?: { maxWorkers?: unknown } }).test?.maxWorkers;
    expect(Number.isInteger(n)).toBe(true);
    expect(n as number).toBeGreaterThanOrEqual(1);
    expect(n as number).toBeLessThanOrEqual(4);
  });

  it("this run uses no more workers than that", () => {
    const n = (config as { test?: { maxWorkers?: number } }).test!.maxWorkers!;
    const id = Number(process.env.VITEST_POOL_ID);
    expect(Number.isInteger(id)).toBe(true);
    expect(id).toBeLessThanOrEqual(n);
  });
});
