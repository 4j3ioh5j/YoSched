-- Card #613 slice 2: the other servers a server administrator added to this server's Admin home (a name and the
-- server's own web address; Open goes there, where the person signs in). Links only: nothing is fetched from them.
-- Carried in the server's backup (directory format 10). Additive: an older build never reads this table (a
-- rollback is code-only). It starts empty.

CREATE TABLE "other_servers" (
  "id" TEXT NOT NULL,
  "name" VARCHAR(100) NOT NULL,
  "address" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "other_servers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "other_servers_address_key" ON "other_servers"("address");
