import { appendFile, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";

export const logLevels = ["error", "info", "verbose"] as const;
export type LogLevel = typeof logLevels[number];

type LogField = string | number | boolean;
type LogFields = Record<string, LogField>;

const millisecondsPerDay = 86_400_000;
const logName = /^importer-(\d{4}-\d{2}-\d{2})\.jsonl$/;

export function logFileName(name: string): string {
  return name.replace(/[A-Z]{2}[ ._-]?\d[ ._-]?\d(?:[ ._-]?[A-Z0-9]){11,30}/gi, "[redacted-iban]");
}

export class Logger {
  private lastRetentionDay = "";

  constructor(
    private readonly directory: string,
    private readonly level: LogLevel,
    private readonly retentionDays: number,
  ) {}

  async retain(): Promise<void> {
    const today = new Date().toISOString().slice(0, 10);
    if (today === this.lastRetentionDay) return;

    const threshold = Date.parse(today) - (this.retentionDays - 1) * millisecondsPerDay;
    for (const entry of await readdir(this.directory, { withFileTypes: true })) {
      const match = logName.exec(entry.name);
      if (entry.isFile() && match && Date.parse(match[1]) < threshold) {
        await unlink(join(this.directory, entry.name));
      }
    }
    this.lastRetentionDay = today;
  }

  async write(level: LogLevel, event: string, message: string, fields: LogFields = {}): Promise<void> {
    if (logLevels.indexOf(level) > logLevels.indexOf(this.level)) return;

    const timestamp = new Date().toISOString();
    const line = JSON.stringify({ timestamp, level, event, message, ...fields });
    const date = timestamp.slice(0, 10);
    await appendFile(join(this.directory, `importer-${date}.jsonl`), `${line}\n`, { mode: 0o600 });
  }
}
