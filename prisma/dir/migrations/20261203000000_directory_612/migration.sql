-- Card #612: the directory. Runs in schema yosched_dir (the migrate URL's ?schema=).

-- CreateTable
CREATE TABLE "companies" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "companies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "schedules" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "schemaName" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'provisioning',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "schedules_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "companies_slug_key" ON "companies"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "schedules_schemaName_key" ON "schedules"("schemaName");

-- CreateIndex
CREATE UNIQUE INDEX "schedules_companyId_slug_key" ON "schedules"("companyId", "slug");

-- AddForeignKey
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The schedule-name rule the app relies on (search_path and lock keys use it unquoted).
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_schemaName_check" CHECK ("schemaName" ~ '^(public|s_[a-z0-9]{1,40})$');
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_status_check" CHECK ("status" IN ('provisioning', 'ready', 'failed', 'archived'));

-- The schedule this server has always had: its tables stay in schema public.
-- Fixed ids, so every server's first schedule is the same row (and this is idempotent).
INSERT INTO "companies" ("id", "slug", "name", "status", "updatedAt")
VALUES ('cmain0000000000000000000', 'main', 'Main', 'active', CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "schedules" ("id", "companyId", "slug", "name", "schemaName", "status", "updatedAt")
VALUES ('smain0000000000000000000', 'cmain0000000000000000000', 'main', 'Main', 'public', 'ready', CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;
