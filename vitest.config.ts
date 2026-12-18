import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    setupFiles: ["src/test-setup.ts"],
    globalSetup: ["scripts/vitest-global-setup.mjs"],
    // Card #735: database tests share the computer with other agents' runs; 5 s (10 s for a setup
    // step) timed out under load and stopped deploys. A test that really hangs still fails.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Card #753 slice G: next-auth imports "next/server" without an extension, which Node's own ESM loader refuses;
    // run through Vite instead, so a test can drive the installed Auth.js (public-address-auth-753g.test.ts).
    server: { deps: { inline: ["next-auth"] } },
    // Card #1040: the suite runs inside a 4G memory cap (deploy.sh, the test shims). The default, one fork per CPU but
    // one (15 on the dev host), reached the cap within 33 s: each fork holds ~200 MB and every real-database file starts
    // its own Postgres. A fixed count keeps the peak the same on any host (vitest-workers-1040.test.ts).
    maxWorkers: 4,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
});
