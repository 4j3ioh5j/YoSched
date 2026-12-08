-- Card #613 slice 3a: a company frozen for its move to another server (one of the other_servers rows, copied
-- here as a snapshot so editing that list later changes nothing about a move in progress). While a row exists
-- the company is read-only: the app refuses writes to its schedules' data and to its directory rows (423).
-- Slice 3c sets toCompanySlug and movedAt at the switch.
-- No foreign key: a first-run restore puts this table back before the companies are rebuilt (under the same
-- ids), and a row whose company is not here is ignored by every reader. No trigger: the app code is the only
-- enforcement, so a restore never trips over the move it replaces. Carried in the server's backup (directory
-- format 11). Additive, but NOT code-only to roll back while a row exists: an older build would ignore the
-- freeze, so deploy.sh (scripts/check-company-moves.sh) refuses such a build until the move is finished or
-- undone.

CREATE TABLE "company_moves" (
  "companyId" TEXT NOT NULL,
  "toName" VARCHAR(100) NOT NULL,
  "toAddress" TEXT NOT NULL,
  "frozenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "toCompanySlug" TEXT,
  "movedAt" TIMESTAMPTZ(3),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "company_moves_pkey" PRIMARY KEY ("companyId"),
  CONSTRAINT "company_moves_switch_pair" CHECK (("toCompanySlug" IS NULL) = ("movedAt" IS NULL))
);
