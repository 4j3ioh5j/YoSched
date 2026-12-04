-- Card #686: a schedule a rebuild from a logins backup made, not finished yet ('rebuilding'). Its row
-- and addresses stay reserved; the server administrator resumes or discards it. The startup cleanup
-- removes only 'provisioning' rows, so it never touches one. Additive: an older build lists it as not
-- ready, and the wider check accepts every value the older build writes.

ALTER TABLE "schedules" DROP CONSTRAINT "schedules_status_check";
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_status_check" CHECK ("status" IN ('provisioning', 'rebuilding', 'ready', 'failed', 'archived'));
