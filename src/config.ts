import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { defaultLogRetentionDays, logLevels, type LogLevel } from "./logging.js";
import { normalizeIban, type AccountMapping } from "./model.js";
import type { ActualSettings } from "./actual.js";

export class ConfigError extends Error {}

export interface Config {
  root: string;
  mappings: Map<string, AccountMapping>;
  settleTimeMs: number;
  logLevel: LogLevel;
  logRetentionDays: number;
  actual: ActualSettings;
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function positiveInteger(value: unknown, fallback: number, max: number, field: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new ConfigError(`${field} must be a positive integer no greater than ${max}.`);
  }
  return value;
}

function readMappings(value: unknown): Map<string, AccountMapping> {
  if (!record(value) || Object.keys(value).length === 0) {
    throw new ConfigError("accounts must define at least one IBAN mapping.");
  }

  const mappings = new Map<string, AccountMapping>();
  for (const [rawIban, mapping] of Object.entries(value)) {
    const iban = normalizeIban(rawIban);
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban) || mappings.has(iban)) {
      throw new ConfigError("accounts contains an invalid or duplicate IBAN key.");
    }
    if (!record(mapping) || typeof mapping.accountName !== "string" ||
        !mapping.accountName.trim() || typeof mapping.currency !== "string" ||
        !/^[A-Z]{3}$/.test(mapping.currency)) {
      throw new ConfigError("Every account requires accountName and a three-letter currency code.");
    }
    mappings.set(iban, { accountName: mapping.accountName, currency: mapping.currency });
  }
  return mappings;
}

function serverUrl(text: string | undefined): string {
  try {
    if (!text) throw new Error();
    const url = new URL(text);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.search || url.hash) throw new Error();
    return url.href.replace(/\/$/, "");
  } catch {
    throw new ConfigError("ACTUAL_SERVER_URL must be an HTTP(S) URL without credentials, a query or a fragment.");
  }
}

export async function readConfig(env: NodeJS.ProcessEnv, root: string): Promise<Config> {
  let yaml: string;
  try {
    yaml = await readFile(join(root, "config.yaml"), "utf8");
  } catch (error) {
    throw new ConfigError("config.yaml could not be read. Check that it exists and is readable.", { cause: error });
  }
  let settings: unknown;
  try {
    settings = parse(yaml, {
      maxAliasCount: 0,
      strict: true,
      uniqueKeys: true,
    });
  } catch {
    throw new ConfigError("config.yaml could not be parsed as a valid YAML document.");
  }
  if (!record(settings)) throw new ConfigError("config.yaml must contain a YAML mapping.");

  const mappings = readMappings(settings.accounts);
  const logLevel = settings.logLevel ?? "error";
  if (!logLevels.some((level) => level === logLevel)) {
    throw new ConfigError("logLevel must be error, info or verbose.");
  }
  const syncId = env.ACTUAL_SYNC_ID?.trim();
  if (!syncId) throw new ConfigError("ACTUAL_SYNC_ID must be set.");
  const apiKey = env.ACTUAL_API_KEY?.trim();
  if (!apiKey || !/^actual_[A-Za-z0-9_-]+$/.test(apiKey)) {
    throw new ConfigError("ACTUAL_API_KEY must contain a budget-scoped Actual API key.");
  }

  return {
    root,
    mappings,
    settleTimeMs: positiveInteger(settings.settleTimeMs, 10_000, 86_400_000, "settleTimeMs"),
    logLevel: logLevel as LogLevel,
    logRetentionDays: positiveInteger(settings.logRetentionDays, defaultLogRetentionDays, 36_500, "logRetentionDays"),
    actual: {
      serverUrl: serverUrl(env.ACTUAL_SERVER_URL),
      syncId,
      apiKey,
      encryptionPassword: env.ACTUAL_ENCRYPTION_PASSWORD || undefined,
      cachePath: resolve(env.ACTUAL_CACHE_PATH ?? join(root, ".actual-cache")),
    },
  };
}
