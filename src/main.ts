import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ActualBudget } from "./actual.js";
import { ConfigError, readConfig } from "./config.js";
import { Logger } from "./logging.js";
import { Watcher } from "./watcher.js";

function reportStartupError(error: unknown): void {
  const message = error instanceof ConfigError
    ? error.message
    : "The importer stopped because its runtime, storage or log directory was unavailable.";
  process.stderr.write(`${JSON.stringify({
    timestamp: new Date().toISOString(),
    level: "error",
    event: "service_failed",
    message,
  })}\n`);
}

async function main(): Promise<void> {
  process.umask(0o077);
  const config = await readConfig(process.env);
  for (const directory of ["pending", "done", "error", "logs"]) {
    await mkdir(join(config.root, directory), { recursive: true });
  }
  await mkdir(config.actual.cachePath, { recursive: true });
  const logger = new Logger(join(config.root, "logs"), config.logLevel, config.logRetentionDays);
  const signal = new AbortController();
  const stop = () => signal.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const budget = new ActualBudget(config.actual);
  const watcher = new Watcher(config, budget, logger);
  try {
    await logger.retain();
    await logger.write("info", "service_started", "File Sync started.");
    await watcher.run(signal.signal);
    await logger.write("info", "service_stopped", "File Sync stopped.");
  } finally {
    await budget.close();
  }
}

main().catch((error: unknown) => {
  reportStartupError(error);
  process.exitCode = 1;
});
