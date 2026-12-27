import * as api from "@actual-app/api";
import { InputError, type AccountMapping, type Statement, type SourceTransaction } from "./model.js";

export interface ActualSettings {
  serverUrl: string;
  syncId: string;
  apiKey: string;
  encryptionPassword?: string;
  cachePath: string;
}

export interface AccountImport {
  accountId: string;
  transactions: SourceTransaction[];
}

type ActualStage = "connect" | "download_budget" | "sync_before_import" | "read_accounts"
  | "import_transactions" | "synchronize_budget" | "close_session";

export class ActualError extends Error {
  constructor(
    readonly stage: ActualStage,
    readonly resultCount?: number,
    options?: ErrorOptions,
  ) {
    super("An Actual Budget operation could not be confirmed.", options);
  }
}

const importOptions = { reimportDeleted: false, defaultCleared: true };

export class ActualBudget {
  private initialized = false;
  private budgetLoaded = false;
  private stage?: ActualStage;

  constructor(private readonly settings: ActualSettings) {}

  get activeStage(): ActualStage | undefined {
    return this.stage;
  }

  private async run<T>(stage: ActualStage, operation: () => Promise<T>): Promise<T> {
    this.stage = stage;
    try {
      return await operation();
    } catch (error) {
      throw new ActualError(stage, undefined, { cause: error });
    } finally {
      this.stage = undefined;
    }
  }

  private async connect(): Promise<void> {
    if (!this.initialized) {
      this.initialized = true;
      await this.run("connect", () => api.init({
        serverURL: this.settings.serverUrl,
        sessionToken: this.settings.apiKey,
        dataDir: this.settings.cachePath,
        verbose: false,
      }));
    }
    if (!this.budgetLoaded) {
      await this.run("download_budget", () => api.downloadBudget(this.settings.syncId, {
        password: this.settings.encryptionPassword,
      }));
      this.budgetLoaded = true;
    }
  }

  async prepare(
    statements: Statement[],
    mappings: ReadonlyMap<string, AccountMapping>,
  ): Promise<AccountImport[]> {
    await this.connect();
    await this.run("sync_before_import", () => api.sync());
    const accounts = await this.run("read_accounts", () => api.getAccounts());

    const grouped = new Map<string, Map<string, SourceTransaction>>();
    for (const statement of statements) {
      const mapping = mappings.get(statement.iban);
      if (!mapping) throw new InputError("unmapped_iban", "The statement IBAN has no account mapping.");
      const matches = accounts.filter((account) => account.name === mapping.accountName);
      if (matches.length !== 1) {
        throw new InputError(
          matches.length === 0 ? "account_missing" : "account_ambiguous",
          "The mapped account name does not identify exactly one Actual account.",
        );
      }
      const accountId = matches[0].id;
      const existing = grouped.get(accountId) ?? new Map<string, SourceTransaction>();
      grouped.set(accountId, existing);
      for (const transaction of statement.transactions) {
        // Actual does not consistently deduplicate repeated IDs in one call.
        const previous = existing.get(transaction.imported_id);
        if (previous) {
          if (previous.amount !== transaction.amount || previous.date !== transaction.date) {
            throw new InputError("reference_conflict", "One import ID refers to different bookings in this input.");
          }
          continue;
        }
        existing.set(transaction.imported_id, transaction);
      }
    }
    return [...grouped].map(([accountId, transactions]) => ({
      accountId,
      transactions: [...transactions.values()],
    }));
  }

  async apply(groups: AccountImport[]): Promise<{ added: number; updated: number }> {
    let added = 0;
    let updated = 0;
    for (const { accountId, transactions } of groups) {
      if (transactions.length === 0) continue;
      const result = await this.run("import_transactions", () => api.importTransactions(
        accountId,
        transactions.map((transaction) => ({ ...transaction, account: accountId })),
        importOptions,
      ));
      if (result.errors.length > 0) {
        throw new ActualError("import_transactions", result.errors.length);
      }
      added += result.added.length;
      updated += result.updated.length;
    }
    return { added, updated };
  }

  async synchronize(): Promise<void> {
    await this.run("synchronize_budget", () => api.sync());
  }

  async close(): Promise<void> {
    if (!this.initialized) return;
    try {
      await this.run("close_session", () => api.shutdown());
    } finally {
      this.initialized = false;
      this.budgetLoaded = false;
    }
  }
}
