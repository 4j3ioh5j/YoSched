// Card #315: once per server process, start the automatic backup scheduler. It does nothing
// until automatic backups are switched on in Settings › Backup and Restore.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const { startAutoBackups } = await import("./lib/backup/auto-service");
  startAutoBackups();
  // Card #612 S3b: a schedule left half-made by a stopped server is removed (its schema and its row).
  const { cleanupAbandonedOnStartup } = await import("./lib/directory/provision");
  void cleanupAbandonedOnStartup();
}
