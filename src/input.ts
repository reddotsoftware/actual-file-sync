import { crc32 } from "node:zlib";
import { fromBufferPromise } from "yauzl";
import { readCamt } from "./camt.js";
import { InputError, type AccountMapping, type Statement } from "./model.js";

export const maxInputBytes = 64 * 1024 * 1024;
const maxExpandedBytes = 128 * 1024 * 1024;
const maxArchiveEntries = 1000;
const zipSignatures = new Set([0x04034b50, 0x06054b50, 0x08074b50]);

function isZip(content: Buffer): boolean {
  return content.length >= 4 && zipSignatures.has(content.readUInt32LE(0));
}

export async function readInput(
  content: Buffer,
  mappings: ReadonlyMap<string, AccountMapping>,
  onMember: (entry: number, size: number) => Promise<void>,
): Promise<Statement[]> {
  if (!isZip(content)) return readCamt(content, mappings);
  let archive: Awaited<ReturnType<typeof fromBufferPromise>> | undefined;
  try {
    archive = await fromBufferPromise(content, { validateEntrySizes: true, strictFileNames: true });
    if (archive.entryCount > maxArchiveEntries) {
      throw new InputError("zip_entry_limit", "The ZIP archive contains too many entries.");
    }

    const statements: Statement[] = [];
    let expanded = 0;
    let entryNumber = 0;
    for await (const entry of archive.eachEntry()) {
      entryNumber++;
      if (entry.isEncrypted()) {
        throw new InputError("encrypted_zip", "Encrypted ZIP entries are not supported.");
      }
      if (entry.fileName.endsWith("/")) continue;

      try {
        if (entry.uncompressedSize > maxInputBytes || expanded + entry.uncompressedSize > maxExpandedBytes) {
          throw new InputError("zip_size_limit", "The ZIP archive exceeds the supported expanded size.");
        }
        const stream = await archive.openReadStreamPromise(entry);
        const chunks: Buffer[] = [];
        let size = 0;
        let checksum = 0;
        for await (const chunk of stream) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          expanded += bytes.length;
          if (size > maxInputBytes || expanded > maxExpandedBytes) {
            stream.destroy();
            throw new InputError("zip_size_limit", "The ZIP archive exceeds the supported expanded size.");
          }
          checksum = crc32(bytes, checksum);
          chunks.push(bytes);
        }
        if (size !== entry.uncompressedSize || checksum !== entry.crc32) {
          throw new InputError("zip_integrity", "The ZIP entry failed integrity verification.");
        }
        const xml = Buffer.concat(chunks, size);
        if (isZip(xml)) throw new InputError("nested_zip", "Nested ZIP archives are not supported.");
        statements.push(...readCamt(xml, mappings));
        await onMember(entryNumber, size);
      } catch (error) {
        if (error instanceof InputError) {
          throw new InputError(error.reason, `ZIP entry ${entryNumber}: ${error.message}`);
        }
        throw new InputError("invalid_zip_entry", `ZIP entry ${entryNumber} could not be read.`);
      }
    }
    if (!statements.length) throw new InputError("empty_zip", "The ZIP archive contains no CAMT.053 statements.");
    return statements;
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("invalid_zip", "The ZIP archive could not be opened or fully read.");
  } finally {
    archive?.close();
  }
}
