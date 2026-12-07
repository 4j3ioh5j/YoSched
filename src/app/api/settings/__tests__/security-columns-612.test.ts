import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { NextRequest } from "next/server";
import { db } from "@/lib/__tests__/fake-prisma";

// Card #612 S3a (r3 R2): requireTotp and deviceTrustDays are server security settings in the
// directory. No schedule-side writer may change the first schedule's compatibility copy: an old
// browser bundle that sends the trusted-device days to the schedule settings changes nothing.

vi.mock("@/lib/auth-guard", () => ({ getSession: async () => ({ error: null, session: { user: { id: "u1" } }, userId: "u1", permissions: ["settings:edit"], staffId: null, isServerAdmin: false }) }));
vi.mock("@/lib/prisma", async () => ({ prisma: (await import("@/lib/__tests__/fake-prisma")).prisma }));

import { PUT } from "../scheduling-preferences/route";

const req = (body: unknown) => ({ json: async () => body }) as unknown as NextRequest;
const SRC = path.join(__dirname, "../../../..");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) return n === "__tests__" || n === "generated" ? [] : files(p);
    return /\.(ts|tsx)$/.test(n) && !/\.test\.tsx?$/.test(n) ? [p] : [];
  });
}

beforeEach(() => {
  db.reset();
  db.prefs = { id: "default", deviceTrustDays: 7, requireTotp: true, maxLeavePerDay: 1 };
});

describe("card #612 S3a: the schedule settings no longer write the security columns", () => {
  it("PUT scheduling-preferences with deviceTrustDays: the other fields save, the trust days do not", async () => {
    const res = await PUT(req({ deviceTrustDays: 365, requireTotp: false, maxLeavePerDay: 3 }));
    expect(res.status).toBe(200);
    expect(db.prefs).toMatchObject({ deviceTrustDays: 7, requireTotp: true, maxLeavePerDay: 3 });
  });

  it("no source file writes requireTotp or deviceTrustDays through schedulingPreferences (seed.ts excepted)", () => {
    const writes = /schedulingPreferences\.(upsert|update|updateMany|create|createMany)\b/;
    const bad = files(SRC).filter((f) => {
      const text = readFileSync(f, "utf8");
      return writes.test(text) && /\b(requireTotp|deviceTrustDays)\b/.test(text);
    }).map((f) => path.relative(SRC, f));
    expect(bad).toEqual([]);
  });
});

describe("card #612 S3a: the browser changes the server security settings in one place", () => {
  const APP = path.resolve(__dirname, "../../../..", "app");
  const read = (f: string) => readFileSync(path.join(APP, f), "utf8");
  it("the Users page no longer sends either setting (the switch is a notice)", () => {
    const users = read("users/users-page.tsx");
    expect(users).not.toMatch(/deviceTrustDays/);
    const sw = read("users/require-totp-switch.tsx");
    expect(sw).not.toMatch(/method:\s*"PUT"/);
    expect(sw).not.toMatch(/type="checkbox"/);
  });
  it("Server Security lives on Admin › Server (card #753); Settings links server administrators there; it saves through the directory route", () => {
    const page = read("settings/settings-page.tsx");
    expect(page).not.toMatch(/<ServerSecuritySection \/>/);
    expect(page).toMatch(/\{isServerAdmin && \(\s*<>\s*<SectionGroup label="Server" \/>[\s\S]{0,300}data-server-settings-group[\s\S]{0,200}\/admin\/server/);
    expect(read("admin/server/server-settings.tsx")).toMatch(/<ServerSecurityPanel onError=/);
    expect(read("settings/page.tsx")).toMatch(/isServerAdmin=\{isServerAdmin === true\}/);
    const panel = read("settings/server-security-panel.tsx");
    expect(panel).toMatch(/const URL = "\/api\/dir\/security-settings"/);
    expect(panel).toMatch(/method: "PUT"/);
    expect(panel).not.toMatch(/\/api\/settings\/(require-totp|scheduling-preferences)/);
  });
});
