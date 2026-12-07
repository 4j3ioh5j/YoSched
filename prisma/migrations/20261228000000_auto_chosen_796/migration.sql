-- Card #796 slice 1: when a person last switched this schedule's automatic backup on or off (NULL = never
-- chosen). The later default-on step turns on only schedules nobody chose for, and never one switched off.
-- Additive: an older build never reads it (a rollback is code-only), and a backup carries it as a column.

ALTER TABLE "backup_settings" ADD COLUMN "autoChosenAt" TIMESTAMP(3);
