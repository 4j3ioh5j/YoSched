import { describe, expect, it } from "vitest";
import config from "../../vitest.config";

// Card #735: the deploy runs every test first. A test that uses the database had 5 seconds, so a
// busy computer (other agents' test runs) made a few of them time out and stopped the deploy with
// nothing wrong in the code. Every test now has 30 seconds; a test that really hangs still fails.
describe("card #735: a busy computer doesn't stop a deploy", () => {
  it("every test has at least 30 seconds", () => {
    expect((config as { test?: { testTimeout?: number } }).test?.testTimeout ?? 5000).toBeGreaterThanOrEqual(30_000);
  });
  it("and at most two minutes, so a test that hangs still fails the run", () => {
    expect((config as { test?: { testTimeout?: number } }).test?.testTimeout ?? 5000).toBeLessThanOrEqual(120_000);
  });
  it("setup and cleanup steps too (they make and drop database schemas)", () => {
    const hook = (config as { test?: { hookTimeout?: number } }).test?.hookTimeout ?? 10_000;
    expect(hook).toBeGreaterThanOrEqual(30_000);
    expect(hook).toBeLessThanOrEqual(120_000);
  });
});
