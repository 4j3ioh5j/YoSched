-- Card #655: file name templates for a month export and a range export (null = built-in defaults).
ALTER TABLE "scheduling_preferences" ADD COLUMN "exportFileNameMonth" TEXT;
ALTER TABLE "scheduling_preferences" ADD COLUMN "exportFileNameRange" TEXT;
