import { createHash } from "node:crypto";
import { SaxesParser } from "saxes";
import {
  InputError,
  normalizeIban,
  type AccountMapping,
  type SourceTransaction,
  type Statement,
} from "./model.js";

interface Element {
  name: string;
  namespace: string;
  currency?: string;
  text: string;
  children: Element[];
}

const camtNamespace = /^urn:iso:std:iso:20022:tech:xsd:camt\.053\.\d{3}\.\d{2}$/;
const placeholderReferences = new Set([
  "NONREF", "NOREF", "NOTPROVIDED", "NOTAVAILABLE", "UNKNOWN", "N/A",
]);

function decodeXml(content: Buffer): string {
  let encoding = "utf-8";
  if (content.subarray(0, 2).equals(Buffer.from([0xff, 0xfe])) ||
      (content[0] === 0x3c && content[1] === 0x00)) {
    encoding = "utf-16le";
  } else if (content.subarray(0, 2).equals(Buffer.from([0xfe, 0xff])) ||
      (content[0] === 0x00 && content[1] === 0x3c)) {
    encoding = "utf-16be";
  } else {
    const header = content.subarray(0, 512).toString("latin1").replace(/^ï»¿/, "");
    encoding = /^<\?xml\s+[^?]*\bencoding\s*=\s*["']([^"']+)["']/i.exec(header)?.[1] ??
      encoding;
  }
  return new TextDecoder(encoding, { fatal: true }).decode(content);
}

function parseXml(content: Buffer): Element {
  const stack: Element[] = [];
  let root: Element | undefined;
  let elementCount = 0;
  const parser = new SaxesParser({ xmlns: true });
  parser.on("doctype", () => {
    throw new InputError("xml_doctype", "XML document type declarations are not supported.");
  });
  parser.on("opentag", (tag) => {
    elementCount++;
    if (elementCount > 500_000) {
      throw new InputError("xml_element_limit", "The XML document contains too many elements.");
    }
    if (stack.length >= 64) {
      throw new InputError("xml_depth", "XML nesting exceeds the supported depth.");
    }
    const element: Element = {
      name: tag.local,
      namespace: tag.uri,
      currency: tag.attributes.Ccy?.value,
      text: "",
      children: [],
    };
    const parent = stack.at(-1);
    if (parent) {
      parent.children.push(element);
    } else {
      root = element;
    }
    stack.push(element);
  });
  const appendText = (value: string) => {
    const current = stack.at(-1);
    if (current) current.text += value;
  };
  parser.on("text", appendText);
  parser.on("cdata", appendText);
  parser.on("closetag", () => stack.pop());
  try {
    parser.write(decodeXml(content)).close();
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("invalid_xml", "The input is not well-formed XML or uses an unsupported encoding.");
  }
  if (!root || root.name !== "Document" || !camtNamespace.test(root.namespace)) {
    throw new InputError("not_camt053", "The XML document does not identify itself as CAMT.053.");
  }
  return root;
}

function children(element: Element | undefined, name: string): Element[] {
  return element?.children.filter((child) =>
    child.name === name && child.namespace === element.namespace,
  ) ?? [];
}

function node(element: Element | undefined, ...path: string[]): Element | undefined {
  return path.reduce((parent, name) => {
    const matches = children(parent, name);
    if (matches.length > 1) {
      throw new InputError("ambiguous_xml", `The CAMT.053 document repeats the ${name} field unexpectedly.`);
    }
    return matches[0];
  }, element);
}

function value(element: Element | undefined, ...path: string[]): string | undefined {
  return node(element, ...path)?.text.trim() || undefined;
}

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function reference(text: string | undefined): string | undefined {
  if (!text || placeholderReferences.has(text.toUpperCase()) || /^0+$/.test(text)) {
    return undefined;
  }
  return text;
}

function numericAmount(element: Element | undefined, currency: string): bigint {
  if (!element) throw new InputError("missing_amount", "A booked amount is missing.");
  if (element.currency !== currency) {
    throw new InputError("currency_mismatch", "A booked amount differs from the configured account currency.");
  }
  const match = /^\+?(\d{1,18})(?:\.(\d+))?$/.exec(element.text.trim());
  if (!match || /[1-9]/.test(match[2]?.slice(2) ?? "")) {
    throw new InputError("invalid_amount", "The booking amount cannot be represented exactly in Actual's hundredths.");
  }
  return BigInt(match[1]) * 100n + BigInt((match[2] ?? "").slice(0, 2).padEnd(2, "0"));
}

function direction(indicator: string | undefined): bigint {
  if (indicator === "DBIT") return -1n;
  if (indicator === "CRDT") return 1n;
  throw new InputError("invalid_direction", "A booked amount has no valid debit or credit indicator.");
}

function bookingDate(entry: Element): string {
  const bookDate = value(entry, "BookgDt", "Dt");
  const bookDateTime = value(entry, "BookgDt", "DtTm");
  const date = bookDate
    ? /^(\d{4}-\d{2}-\d{2})(?:Z|[+-]\d{2}:\d{2})?$/.exec(bookDate)?.[1]
    : /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/.exec(bookDateTime ?? "")?.[1];
  if (!date) {
    throw new InputError("booking_date", "A booked entry has no valid booking date.");
  }
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new InputError("booking_date", "A booked entry has no valid booking date.");
  }
  return date;
}

function detailAmount(detail: Element, currency: string): bigint {
  const candidates = [
    node(detail, "Amt"),
    node(detail, "AmtDtls", "TxAmt", "Amt"),
    node(detail, "AmtDtls", "CntrValAmt", "Amt"),
  ];
  const bookedAmount = candidates.find((item) => item?.currency === currency);
  if (!bookedAmount) {
    throw new InputError(
      "missing_detail_amount",
      "A split payment has no amount in the configured account currency.",
    );
  }
  return numericAmount(bookedAmount, currency);
}

function onOneLine(text: string): string {
  return text.trim().replace(/\s*[\r\n]+\s*/g, " ");
}

function makeTransaction(
  entry: Element,
  detail: Element | undefined,
  date: string,
  amount: bigint,
  importedId: string,
  split: boolean,
): SourceTransaction {
  const minorUnits = Number(amount);
  if (!Number.isSafeInteger(minorUnits)) {
    throw new InputError("amount_range", "An amount exceeds the exact integer range supported by the importer.");
  }
  const party = amount < 0n ? "Cdtr" : "Dbtr";
  const relatedParties = node(detail, "RltdPties");
  const counterparty = value(relatedParties, party, "Pty", "Nm") ?? value(relatedParties, party, "Nm");
  const additionalText = value(detail, "AddtlTxInf") ?? (split ? undefined : value(entry, "AddtlNtryInf"));
  const payeeName = counterparty ?? additionalText;

  const remittance = node(detail, "RmtInf");
  const structured = children(remittance, "Strd");
  const referenceParts = [...new Set([
    ...children(remittance, "Ustrd").map((item) => item.text),
    ...structured.map((item) => value(item, "CdtrRefInf", "Ref")),
    ...structured.flatMap((item) => children(item, "AddtlRmtInf").map((line) => line.text)),
  ].map((part) => onOneLine(part ?? "")).filter(Boolean))];

  const additionalNote = additionalText && additionalText !== payeeName &&
    !referenceParts.includes(onOneLine(additionalText)) ? additionalText : undefined;
  const referenceLine = referenceParts.length ? "Ref. " + referenceParts.join(" | ") : undefined;
  const notes = [additionalNote, referenceLine].filter(Boolean).join("\n");

  return {
    date,
    amount: minorUnits,
    ...(payeeName ? { payee_name: payeeName } : {}),
    ...(notes ? { notes } : {}),
    cleared: true,
    imported_id: importedId,
  };
}

interface IdentifiedTransaction {
  transaction: SourceTransaction;
  fileId: string;
}

function readEntry(
  entry: Element,
  currency: string,
  fingerprint: string,
  statementIndex: number,
  entryIndex: number,
): IdentifiedTransaction[] {
  const status = value(entry, "Sts", "Cd") ?? value(entry, "Sts");
  if (!status) throw new InputError("missing_status", "An entry has no status.");
  if (status !== "BOOK") return [];

  const date = bookingDate(entry);
  const indicator = value(entry, "CdtDbtInd");
  const total = numericAmount(node(entry, "Amt"), currency) * direction(indicator);
  const groups = children(entry, "NtryDtls");
  const details = groups.flatMap((group) => {
    const detailRows = children(group, "TxDtls");
    const count = value(group, "Btch", "NbOfTxs");
    if (count !== undefined && (!/^\d+$/.test(count) || Number(count) !== detailRows.length)) {
      throw new InputError("batch_count", "The declared batch count differs from the available payments.");
    }
    return detailRows;
  });
  const split = details.length > 1 || groups.some((group) => node(group, "Btch") !== undefined);
  if (split && details.length === 0) {
    throw new InputError("batch_without_details", "A batch entry has no payment details.");
  }
  const rows = details.length ? details : [undefined];
  const amounts = split
    ? details.map((detail) => detailAmount(detail, currency) * direction(value(detail, "CdtDbtInd") ?? indicator))
    : [total];
  if (amounts.reduce((sum, amount) => sum + amount, 0n) !== total) {
    throw new InputError("batch_amount_mismatch", "Split payment amounts do not equal the booked batch amount.");
  }

  return rows.map((detail, index) => {
    const bankReference = reference(value(detail, "Refs", "AcctSvcrRef")) ??
      (!split ? reference(value(entry, "AcctSvcrRef")) : undefined);
    const fileId = `camt-file:${fingerprint}:${statementIndex}:${entryIndex}:${index}`;
    const importedId = bankReference ?? fileId;
    return {
      fileId,
      transaction: makeTransaction(entry, detail, date, amounts[index], importedId, split),
    };
  });
}

export function readCamt(
  content: Buffer,
  mappings: ReadonlyMap<string, AccountMapping>,
): Statement[] {
  const root = parseXml(content);
  const statementNodes = children(node(root, "BkToCstmrStmt"), "Stmt");
  if (!statementNodes.length) {
    throw new InputError("missing_statement", "The CAMT.053 document contains no statements.");
  }
  const fingerprint = digest(content);
  const referenceCounts = new Map<string, number>();
  const parsed = statementNodes.map((statement, statementIndex) => {
    const iban = normalizeIban(value(statement, "Acct", "Id", "IBAN") ?? "");
    const mapping = mappings.get(iban);
    if (!mapping) {
      throw new InputError(
        iban ? "unmapped_iban" : "missing_iban",
        iban ? "The statement IBAN has no account mapping." : "The statement has no account IBAN.",
      );
    }
    const statementCurrency = value(statement, "Acct", "Ccy");
    if (statementCurrency && statementCurrency !== mapping.currency) {
      throw new InputError("currency_mismatch", "The statement currency differs from the configured account currency.");
    }
    const rows = children(statement, "Ntry").flatMap((entry, entryIndex) =>
      readEntry(entry, mapping.currency, fingerprint, statementIndex, entryIndex),
    );
    for (const { transaction } of rows) {
      const id = JSON.stringify([iban, transaction.imported_id]);
      referenceCounts.set(id, (referenceCounts.get(id) ?? 0) + 1);
    }
    return { iban, rows };
  });

  return parsed.map(({ iban, rows }) => ({
    iban,
    transactions: rows.map(({ transaction, fileId }) =>
      // Banks can repeat one batch reference on several details. Preserve each payment.
      (referenceCounts.get(JSON.stringify([iban, transaction.imported_id])) ?? 0) > 1
        ? { ...transaction, imported_id: fileId }
        : transaction,
    ),
  }));
}
