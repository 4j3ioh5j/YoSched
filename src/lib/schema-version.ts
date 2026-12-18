// Card #612: the newest schedule migration this build needs (prisma/migrations). A schedule
// whose database lacks it is refused with a 503 until the deploy migrates it, instead of being
// served half-updated. Adding a migration means updating this name too (a test checks it).
export const REQUIRED_MIGRATION = "20270106000000_merge_agreed_at_show_1038";
