import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, rename } from "node:fs/promises";
import { extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ActualBudget, ActualError } from "./actual.js";
import type { Config } from "./config.js";
import { logFileName, Logger } from "./logging.js";
import { InputError } from "./model.js";
import { maxInputBytes, readInput } from "./input.js";

const pollIntervalMs = 5000;
const firstRetryMs = 30_000;
const maxRetryMs = 900_000;
const actualDeadlineMs = 300_000;

type Outcome =
  | { kind: "done"; transactionCount: number; added: number; updated: number }
  | { kind: "error"; error: InputError };

interface PendingFile {
  stat: Stats;
  nextAttempt: number;
  retries: number;
  inputRetried: boolean;
  outcome?: Outcome;
}

const publicErrorCodes = new Set([
  "budget-not-found", "missing-key", "decrypt-failure", "token-expired",
  "unsupported-key", "out-of-sync-migrations", "invalid-password", "network-failure",
  "ECONNREFUSED", "ECONNRESET", "EACCES", "EPERM", "ENOENT", "ENOSPC",
  "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EXDEV",
]);

function publicCode(error: unknown): string | undefined {
  if (typeof error === "object" && error && "code" in error &&
      typeof error.code === "string" && publicErrorCodes.has(error.code)) return error.code;
  return undefined;
}

async function statIfPresent(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (publicCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

function sameFile(left: Stats | undefined, right: Stats): boolean {
  return !!left?.isFile() && left.dev === right.dev && left.ino === right.ino &&
    left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

async function readStableFile(path: string, snapshot: Stats): Promise<Buffer | undefined> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat();
    if (!sameFile(before, snapshot)) return undefined;
    if (before.size > maxInputBytes) {
      throw new InputError("input_size_limit", "The file exceeds the supported input size.");
    }
    const content = Buffer.allocUnsafe(before.size);
    let offset = 0;
    while (offset < content.length) {
      const { bytesRead } = await handle.read(content, offset, content.length - offset, offset);
      if (!bytesRead) return undefined;
      offset += bytesRead;
    }
    return sameFile(await handle.stat(), snapshot) && sameFile(await statIfPresent(path), snapshot)
      ? content
      : undefined;
  } finally {
    await handle.close();
  }
}

function truncatedName(name: string, maxBytes: number): string {
  let prefix = "";
  let remaining = maxBytes;
  for (const character of name) {
    remaining -= Buffer.byteLength(character);
    if (remaining < 0) break;
    prefix += character;
  }
  return prefix;
}

async function moveOriginal(
  path: string,
  name: string,
  directory: string,
  expected: Stats,
): Promise<string | undefined> {
  if (!sameFile(await statIfPresent(path), expected)) return undefined;
  let destinationName = name;
  const ext = extname(name);
  const extension = Buffer.byteLength(ext) <= 16 ? ext : "";
  const stem = extension ? name.slice(0, -extension.length) : name;
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  for (let index = 0; await statIfPresent(join(directory, destinationName)); index++) {
    const suffix = `-${timestamp}${index ? `-${index}` : ""}${extension}`;
    destinationName = truncatedName(stem, 255 - Buffer.byteLength(suffix)) + suffix;
  }
  // The importer is the sole writer to its destination folders.
  if (!sameFile(await statIfPresent(path), expected)) return undefined;
  await rename(path, join(directory, destinationName));
  return destinationName;
}

export class Watcher {
  private readonly observed = new Map<string, PendingFile>();
  private readonly pendingPath: string;

  constructor(
    private readonly config: Config,
    private readonly budget: ActualBudget,
    private readonly logger: Logger,
  ) {
    this.pendingPath = join(config.root, "pending");
  }

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await this.logger.retain();
      await this.scan(signal);
      if (!signal.aborted) {
        try {
          await delay(Math.min(pollIntervalMs, Math.max(250, this.config.settleTimeMs)), undefined, { signal });
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      }
    }
  }

  private async scan(signal: AbortSignal): Promise<void> {
    const entries = await readdir(this.pendingPath, { withFileTypes: true });
    const names = entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
    const found = new Set(names);
    for (const name of this.observed.keys()) {
      if (!found.has(name)) this.observed.delete(name);
    }
    for (const name of names) {
      if (signal.aborted) break;
      const path = join(this.pendingPath, name);
      const snapshot = await statIfPresent(path);
      if (!snapshot?.isFile()) {
        this.observed.delete(name);
        continue;
      }

      const existing = this.observed.get(name);
      if (!existing || !sameFile(existing.stat, snapshot)) {
        this.observed.set(name, {
          stat: snapshot,
          nextAttempt: performance.now() + this.config.settleTimeMs,
          retries: 0,
          inputRetried: false,
        });
        await this.logger.write(existing ? "verbose" : "info", "file_observed", "File is settling.", {
          file: logFileName(name),
          sizeBytes: snapshot.size,
        });
      } else if (performance.now() >= existing.nextAttempt) {
        await this.process(path, name, existing, signal);
      }
    }
  }

  private async process(path: string, name: string, state: PendingFile, signal: AbortSignal): Promise<void> {
    const file = logFileName(name);
    try {
      if (!state.outcome) await this.importFile(path, name, state, signal);
      if (!state.outcome) return;
      const outcome = state.outcome;
      const destination = await moveOriginal(path, name, join(this.config.root, outcome.kind), state.stat);
      this.observed.delete(name);
      if (!destination) {
        await this.logger.write("info", "file_changed", "The input changed before it could be moved.", { file });
      } else if (outcome.kind === "done") {
        await this.logger.write("info", "file_synchronized", "The synchronized file was moved to done.", {
          file,
          destination: logFileName(destination),
          transactionCount: outcome.transactionCount,
          added: outcome.added,
          updated: outcome.updated,
        });
      } else {
        await this.logger.write("error", "file_rejected", outcome.error.message, {
          file,
          destination: logFileName(destination),
          reason: outcome.error.reason,
        });
      }
    } catch (error) {
      const actualError = error instanceof ActualError;
      const stage = actualError ? error.stage : "file_processing";
      const code = publicCode(actualError ? error.cause : error);
      const retryMs = Math.min(maxRetryMs, firstRetryMs * 2 ** state.retries);
      state.retries++;
      state.nextAttempt = performance.now() + retryMs;
      await this.logger.write("error", "attempt_failed", "Processing could not be confirmed.", {
        file,
        stage,
        attempt: state.retries,
        ...(code ? { reason: code } : {}),
        ...(actualError && error.resultCount !== undefined ? { errorCount: error.resultCount } : {}),
      });
      await this.logger.write("info", "retry_scheduled", "The file remains pending for retry.", {
        file,
        stage,
        retryMs,
      });
      if (actualError) {
        await this.withActualDeadline(file, async () => {
          try {
            await this.budget.close();
          } catch {
            await this.logger.write("error", "actual_close_failed", "The Actual session could not be closed cleanly.", { file });
          }
        });
      }
    }
  }

  private async importFile(path: string, name: string, state: PendingFile, signal: AbortSignal): Promise<void> {
    const file = logFileName(name);
    let statements: Awaited<ReturnType<typeof readInput>>;
    try {
      const content = await readStableFile(path, state.stat);
      if (!content) {
        this.observed.delete(name);
        return;
      }
      const entries: { index: number; size: number }[] = [];
      statements = await readInput(content, this.config.mappings, async (index, size) => {
        entries.push({ index, size });
      });
      for (const entry of entries) {
        await this.logger.write("verbose", "zip_entry_validated", "A ZIP entry passed validation.", {
          file,
          entry: entry.index,
          sizeBytes: entry.size,
        });
      }
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      if (!sameFile(await statIfPresent(path), state.stat)) {
        this.observed.delete(name);
      } else if (!state.inputRetried) {
        state.inputRetried = true;
        state.nextAttempt = performance.now() + this.config.settleTimeMs;
        await this.logger.write("info", "input_recheck_scheduled", "Validation will be repeated after another settling period.", {
          file,
          reason: error.reason,
          retryMs: this.config.settleTimeMs,
        });
      } else {
        state.outcome = { kind: "error", error };
      }
      return;
    }

    if (signal.aborted) return;
    await this.withActualDeadline(file, async () => {
      let groups: Awaited<ReturnType<ActualBudget["prepare"]>>;
      try {
        groups = await this.budget.prepare(statements, this.config.mappings);
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        state.outcome = { kind: "error", error };
        return;
      }
      if (!sameFile(await statIfPresent(path), state.stat) || signal.aborted) return;
      const transactionCount = groups.reduce((sum, group) => sum + group.transactions.length, 0);
      await this.logger.write("verbose", "accounts_resolved", "All statements have an Actual account.", {
        file,
        statementCount: statements.length,
        accountCount: groups.length,
        transactionCount,
      });
      const stats = await this.budget.apply(groups);
      await this.budget.synchronize();
      state.outcome = { kind: "done", transactionCount, ...stats };
    });
  }

  private async withActualDeadline<T>(file: string, operation: () => Promise<T>): Promise<T> {
    const timer = setTimeout(() => {
      // The SDK cannot cancel an in-flight call. Restart without acknowledging the file.
      const message = "Actual did not complete its operation before the deadline. The file remains pending.";
      void this.logger.write("error", "actual_deadline", message, { file }).finally(() => process.exit(1));
      setTimeout(() => process.exit(1), 1000).unref();
    }, actualDeadlineMs);
    try {
      return await operation();
    } finally {
      clearTimeout(timer);
    }
  }
}
