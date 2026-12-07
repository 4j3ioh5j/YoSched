// Card #785: a process that starts the test database harness and waits, so a test can kill it the way a timed-out
// run is killed and check what it leaves behind. Prints one JSON line: the data folder and the postmaster's pid.
import { readFileSync } from "node:fs";
import path from "node:path";
import { startTestPg } from "../pg-harness";

void (async () => {
  const pg = await startTestPg([]);
  const dataDir = pg.dataDir;
  const postmaster = Number(readFileSync(path.join(dataDir, "postmaster.pid"), "utf8").split("\n")[0]);
  process.stdout.write(`${JSON.stringify({ dataDir, postmaster })}\n`);
  setInterval(() => {}, 60_000);
})();
