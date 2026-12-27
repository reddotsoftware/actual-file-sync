export class InputError extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}

export interface AccountMapping {
  accountName: string;
  currency: string;
}

export interface SourceTransaction {
  date: string;
  amount: number;
  payee_name?: string;
  notes?: string;
  cleared: true;
  imported_id: string;
}

export interface Statement {
  iban: string;
  transactions: SourceTransaction[];
}

export function normalizeIban(value: string): string {
  return value.replace(/\s/g, "").toUpperCase();
}
