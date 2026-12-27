import { appendFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { describeError } from "./diagnostics.js";

export const logLevels = ["error", "info", "verbose"] as const;
export type LogLevel = typeof logLevels[number];
export const defaultLogRetentionDays = 90;

type LogField = string | number | boolean;
type LogFields = Record<string, LogField>;

const millisecondsPerDay = 86_400_000;
const logName = /^importer-(\d{4}-\d{2}-\d{2})\.jsonl$/;

export function logFileName(name: string): string {
  return name.replace(/[A-Z]{2}[ ._-]?\d[ ._-]?\d(?:[ ._-]?[A-Z0-9]){11,30}/gi, "[redacted-iban]")
    .replace(/actual_[A-Za-z0-9_-]+/gi, "[redacted-api-key]");
}

function formatLine(timestamp: string, level: LogLevel, event: string, message: string, fields: LogFields): string {
  return JSON.stringify({ timestamp, level, event, message, ...fields }) + "\n";
}

function writeConsole(level: LogLevel, line: string): Promise<void> {
  const stream = level === "error" ? process.stderr : process.stdout;
  return new Promise((resolve, reject) => {
    stream.write(line, (error) => error ? reject(error) : resolve());
  });
}

export function reportLogError(event: string, message: string, fields: LogFields): Promise<void> {
  return writeConsole("error", formatLine(new Date().toISOString(), "error", event, message, fields));
}

export class Logger {
  private lastRetentionDay = "";
  private writeFailed = false;

  constructor(
    private readonly directory: string,
    private readonly level: LogLevel,
    private readonly retentionDays: number,
  ) {}

  async retain(): Promise<void> {
    const today = new Date().toISOString().slice(0, 10);
    if (today === this.lastRetentionDay) return;

    this.lastRetentionDay = today;
    const threshold = Date.parse(today) - (this.retentionDays - 1) * millisecondsPerDay;
    try {
      for (const entry of await readdir(this.directory, { withFileTypes: true })) {
        const match = logName.exec(entry.name);
        if (entry.isFile() && match && Date.parse(match[1]) < threshold) {
          await unlink(join(this.directory, entry.name));
        }
      }
    } catch (error) {
      const { reason, detail } = describeError(error);
      await reportLogError("log_retention_failed", `Could not remove expired log files. ${detail}`, {
        stage: "log_retention",
        reason,
      });
    }
  }

  async write(level: LogLevel, event: string, message: string, fields: LogFields = {}): Promise<void> {
    if (logLevels.indexOf(level) > logLevels.indexOf(this.level)) return;

    const timestamp = new Date().toISOString();
    const line = formatLine(timestamp, level, event, message, fields);
    const date = timestamp.slice(0, 10);
    await writeConsole(level, line);
    try {
      await appendFile(join(this.directory, `importer-${date}.jsonl`), line, { mode: 0o600 });
      this.writeFailed = false;
    } catch (error) {
      if (!this.writeFailed) {
        const { reason, detail } = describeError(error);
        await reportLogError("log_write_failed", `Could not write the JSONL log file. ${detail}`, {
          stage: "write_log",
          reason,
        });
        this.writeFailed = true;
      }
    }
  }
}
