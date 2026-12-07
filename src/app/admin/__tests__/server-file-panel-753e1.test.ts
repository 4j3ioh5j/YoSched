import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// Card #753 slice E1: Admin › Server's backup panel checks a file, then offers what it can restore: sign-ins
// always; one company (here and active); one schedule (here, deleted ones included). A logins file offers
// only sign-ins, as before (PLAN section 6).

const src = (p: string) => readFileSync(path.resolve(__dirname, "../../..", p), "utf8");

describe("the server backup panel", () => {
  it("offers what each file can restore, and says why the rest can't be", async () => {
    const { restoreOptions } = await import("@/app/admin/server/logins-backup-panel");
    expect(restoreOptions({ kind: "logins", sameServer: true, companies: [] } as never).map((o) => o.value)).toEqual(["signins"]);
    const opts = restoreOptions({
      kind: "server", sameServer: true,
      companies: [
        { id: "cx", name: "Company X", slug: "co-x", deletedThen: false, here: "active", schedules: [
          { id: "sa", name: "A", slug: "a", deletedThen: false, here: "active" },
          { id: "sc", name: "C", slug: "c", deletedThen: true, here: "deleted" },
          { id: "sx", name: "X", slug: "x", deletedThen: true, here: "erased" },
        ], notIncluded: [{ scheduleId: "sd", slug: "d", name: "D", status: "rebuilding" }] },
        { id: "cy", name: "Company Y", slug: "co-y", deletedThen: true, here: "deleted", schedules: [{ id: "se", name: "E", slug: "e", deletedThen: true, here: "absent" }], notIncluded: [] },
      ],
    } as never);
    expect(opts.filter((o) => !o.disabled).map((o) => o.value)).toEqual(["signins", "company:cx", "schedule:sa", "schedule:sc"]);
    expect(opts.find((o) => o.value === "company:cy")).toMatchObject({ disabled: true });
    expect(opts.find((o) => o.value === "schedule:sx")!.why).toMatch(/erased/);
    expect(opts.find((o) => o.value === "schedule:se")!.why).toMatch(/rebuild/i);
    // Another server's file: sign-ins only (moving a company in comes with the whole-server restore).
    const other = restoreOptions({ kind: "server", sameServer: false, companies: [{ id: "cx", name: "X", slug: "x", deletedThen: false, here: "active", schedules: [], notIncluded: [] }] } as never);
    expect(other.filter((o) => !o.disabled).map((o) => o.value)).toEqual(["signins"]);
  });

  it("checks the file and restores one part through the server's routes", () => {
    const panel = src("app/admin/server/logins-backup-panel.tsx");
    expect(panel).toMatch(/"\/api\/server\/backup\/check"/);
    expect(panel).toMatch(/"\/api\/server\/backup\/restore"/);
    expect(panel).toMatch(/"\/api\/backup\/directory"/);
  });
});
