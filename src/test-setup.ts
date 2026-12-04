// Card #612: unit tests have no database. Every test sees the one schedule this server has
// always had (schema public), so gated routes resolve it without reading the directory.
// The real-database test (src/lib/__tests__/multi-schedule-612.test.ts) switches this off.
import { setScheduleLoaderForTests } from "@/lib/directory/schedules";
import { setDefaultScheduleForTests } from "@/lib/schedule-context";

setScheduleLoaderForTests(async () => [
  { id: "smain0000000000000000000", companyId: "cmain0000000000000000000", companySlug: "main", slug: "main", name: "Main", schemaName: "public", status: "ready" },
]);
// S3a: requests name their schedule; unit tests call route handlers directly, with no address.
// This default exists only under the test runner (schedule-context.ts ignores it otherwise).
setDefaultScheduleForTests({ id: "smain0000000000000000000", schemaName: "public" });
