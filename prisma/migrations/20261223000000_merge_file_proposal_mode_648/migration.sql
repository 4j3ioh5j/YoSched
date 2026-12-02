-- Card #648 slice 6: what a file value waiting on the schedule does to the auto-scheduler (ignore until approved).
ALTER TABLE "merge_settings" ADD COLUMN "fileProposalMode" TEXT NOT NULL DEFAULT 'ignore';
