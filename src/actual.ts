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

export class ActualError extends Error {
  constructor(
    readonly stage: string,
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

  constructor(private readonly settings: ActualSettings) {}

  private async connect(): Promise<void> {
    if (!this.initialized) {
      this.initialized = true;
      await api.init({
        serverURL: this.settings.serverUrl,
        sessionToken: this.settings.apiKey,
        dataDir: this.settings.cachePath,
        verbose: false,
      });
    }
    if (!this.budgetLoaded) {
      await api.downloadBudget(this.settings.syncId, {
        password: this.settings.encryptionPassword,
      });
      this.budgetLoaded = true;
    }
  }

  async prepare(
    statements: Statement[],
    mappings: ReadonlyMap<string, AccountMapping>,
  ): Promise<AccountImport[]> {
    let accounts: Awaited<ReturnType<typeof api.getAccounts>>;
    try {
      await this.connect();
      await api.sync();
      accounts = await api.getAccounts();
    } catch (error) {
      throw new ActualError("load_budget", undefined, { cause: error });
    }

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
      let result: Awaited<ReturnType<typeof api.importTransactions>>;
      try {
        result = await api.importTransactions(
          accountId,
          transactions.map((transaction) => ({ ...transaction, account: accountId })),
          importOptions,
        );
      } catch (error) {
        throw new ActualError("import_transactions", undefined, { cause: error });
      }
      if (result.errors.length > 0) {
        throw new ActualError("import_transactions", result.errors.length);
      }
      added += result.added.length;
      updated += result.updated.length;
    }
    return { added, updated };
  }

  async synchronize(): Promise<void> {
    try {
      await api.sync();
    } catch (error) {
      throw new ActualError("synchronize_budget", undefined, { cause: error });
    }
  }

  async close(): Promise<void> {
    if (!this.initialized) return;
    try {
      await api.shutdown();
    } finally {
      this.initialized = false;
      this.budgetLoaded = false;
    }
  }
}
