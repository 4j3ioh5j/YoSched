-- Card #753 slice E1 (review r1): when first-run setup was finished by a server backup.
--   server_settings."setupDoneAt"  set by first-run step 1 when its file is a server backup (that file
--                                  restores the sign-ins and every schedule's data, so no schedule step
--                                  follows, whatever the first schedule holds); cleared by step 1 with a
--                                  logins-only file (its schedule step follows). Nothing else writes it.
--                                  While it is set, the first-run gate is closed: the rebuild and every
--                                  other way a schedule becomes ready run, and the setup-code schedule
--                                  restore is not offered.
-- Additive: an older build never reads it (a rollback is code-only; there an empty first schedule makes
-- first run look open again, which only refuses a rebuild).

ALTER TABLE "server_settings" ADD COLUMN "setupDoneAt" TIMESTAMP(3);
