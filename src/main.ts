import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ActualBudget } from "./actual.js";
import { ConfigError, readConfig } from "./config.js";
import { describeError } from "./diagnostics.js";
import { defaultLogRetentionDays, Logger, reportLogError } from "./logging.js";
import { Watcher } from "./watcher.js";

async function main(): Promise<void> {
  process.umask(0o077);
  const root = resolve(process.env.IMPORT_ROOT ?? "./data");
  let stage = "create_log_directory";
  let logger: Logger | undefined;
  let budget: ActualBudget | undefined;
  try {
    const logDirectory = join(root, "logs");
    await mkdir(logDirectory, { recursive: true });
    logger = new Logger(logDirectory, "error", defaultLogRetentionDays);
    stage = "read_config";
    const config = await readConfig(process.env, root);
    logger = new Logger(logDirectory, config.logLevel, config.logRetentionDays);
    for (const directory of ["pending", "done", "error"]) {
      stage = `create_${directory}_directory`;
      await mkdir(join(config.root, directory), { recursive: true });
    }
    stage = "create_cache_directory";
    await mkdir(config.actual.cachePath, { recursive: true });

    const signal = new AbortController();
    const stop = () => signal.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    budget = new ActualBudget(config.actual);
    const watcher = new Watcher(config, budget, logger);
    await logger.write("info", "service_started", "File Sync started.");
    stage = "watch_pending";
    await watcher.run(signal.signal);
    await logger.write("info", "service_stopped", "File Sync stopped.");
  } catch (error) {
    const { reason, detail } = describeError(error);
    const configError = error instanceof ConfigError;
    const message = configError ? error.message : `The importer stopped during ${stage}. ${detail}`;
    const fields = { stage, reason: configError && reason === "unknown_error" ? "invalid_config" : reason };
    process.exitCode = 1;
    if (logger) {
      await logger.write("error", "service_failed", message, fields);
    } else {
      await reportLogError("service_failed", message, fields);
    }
  } finally {
    try {
      await budget?.close();
    } catch (error) {
      const { reason, detail } = describeError(error);
      process.exitCode = 1;
      await logger?.write("error", "actual_close_failed", `Could not close the Actual session. ${detail}`, {
        stage: "close_session",
        reason,
      });
    }
  }
}

void main();
