import { describe, it, expect, vi } from "vitest";

// Card #612 S3b: every server start removes the schedules a stopped server left half-made.
const st = vi.hoisted(() => ({ cleaned: 0 }));
vi.mock("@/lib/backup/auto-service", () => ({ startAutoBackups: () => {} }));
vi.mock("@/lib/directory/provision", () => ({ cleanupAbandonedOnStartup: async () => { st.cleaned++; return 0; } }));

describe("card #612 S3b: server start", () => {
  it("runs the cleanup of half-made schedules", async () => {
    const saved = process.env.NEXT_RUNTIME;
    process.env.NEXT_RUNTIME = "nodejs";
    try {
      const { register } = await import("../instrumentation");
      await register();
      expect(st.cleaned).toBe(1);
    } finally { if (saved === undefined) delete process.env.NEXT_RUNTIME; else process.env.NEXT_RUNTIME = saved; }
  });
});
