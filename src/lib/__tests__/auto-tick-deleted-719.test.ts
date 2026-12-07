import { describe, it, expect, vi } from "vitest";

// Card #719: the automatic backups skip a deleted schedule (it is kept whole; a restore brings it back).

const st = vi.hoisted(() => ({ ticked: [] as string[] }));
vi.mock("@/lib/backup/auto-job", async (orig) => ({
  ...(await orig<typeof import("@/lib/backup/auto-job")>()),
  autoTick: async (_deps: unknown, id: string) => { st.ticked.push(id); },
}));

import { tickEverySchedule } from "@/lib/backup/auto-service";
import { setScheduleLoaderForTests } from "@/lib/directory/schedules";

describe("card #719: tickEverySchedule", () => {
  it("ticks every ready schedule that isn't deleted", async () => {
    setScheduleLoaderForTests(async () => [
      { id: "smain0000000000000000000", companyId: "cmain0000000000000000000", companySlug: "main", slug: "main", name: "Main", schemaName: "public", status: "ready" },
      { id: "sa", companyId: "c1", companySlug: "north", slug: "a", name: "A", schemaName: "s_sa", status: "ready", deleted: true },
      { id: "sb", companyId: "c1", companySlug: "north", slug: "b", name: "B", schemaName: "s_sb", status: "ready", deleted: false },
      { id: "sc", companyId: "c1", companySlug: "north", slug: "c", name: "C", schemaName: "s_sc", status: "provisioning" },
      // Card #719 2b: an erased one, even one whose deleted flag an older build cleared.
      { id: "sd", companyId: "c1", companySlug: "north", slug: "d", name: "D", schemaName: "s_sd", status: "erased", deleted: true, erased: true },
      { id: "se", companyId: "c1", companySlug: "north", slug: "e", name: "E", schemaName: "s_se", status: "erased", deleted: false, erased: true },
    ]);
    try {
      await tickEverySchedule();
      // Card #753: the server's own job ("@server") ticks first.
      expect(st.ticked).toEqual(["@server", "smain0000000000000000000", "sb"]);
    } finally {
      setScheduleLoaderForTests(async () => [
        { id: "smain0000000000000000000", companyId: "cmain0000000000000000000", companySlug: "main", slug: "main", name: "Main", schemaName: "public", status: "ready" },
      ]);
    }
  });
});
