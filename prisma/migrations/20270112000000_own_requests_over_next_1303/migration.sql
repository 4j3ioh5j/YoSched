-- Card #1303: a person's own requests can give up the day off owed after a shift: 'no', 'approve' or 'auto'.
-- Additive, the default is today's behavior. Rollback is code-only (older code never reads it).
ALTER TABLE "shift_types" ADD COLUMN "ownRequestsOverNext" TEXT NOT NULL DEFAULT 'no';
