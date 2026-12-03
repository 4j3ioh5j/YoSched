// Card #612: unit tests have no database. Every test sees the one schedule this server has
// always had (schema public), so gated routes resolve it without reading the directory.
// The real-database test (src/lib/__tests__/multi-schedule-612.test.ts) switches this off.
import { setScheduleLoaderForTests } from "@/lib/directory/schedules";

setScheduleLoaderForTests(async () => [
  { id: "smain0000000000000000000", companyId: "cmain0000000000000000000", slug: "main", name: "Main", schemaName: "public", status: "ready" },
]);
