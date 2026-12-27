import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const require = createRequire(import.meta.url);
const entry = require.resolve("@actual-app/api");
const pkg = JSON.parse(await readFile(resolve(dirname(entry), "../package.json"), "utf8"));
const expectedVersion = "26.12.0";
const expectedSourceHash = "9baf55dc463779a01c898f9c377b55282af7dd64739dfb3ad96f94adf67bd317";

if (pkg.version !== expectedVersion) {
  throw new Error(`Review the weekly upload patch for @actual-app/api ${pkg.version}.`);
}

// Actual #10062: a budget-scoped key can sync transactions, but the separate
// scheduled snapshot upload rejects it and causes the SDK to clear the token.
const original = 'async function possiblyUpload() {\n\tconst { cloudFileId, groupId, lastUploaded } = getPrefs();';
const patched = [
  'async function possiblyUpload() {',
  '\tconst userToken = await getItem("user-token");',
  '\tif (typeof userToken === "string" && userToken.startsWith("actual_")) return;',
  '\tconst { cloudFileId, groupId, lastUploaded } = getPrefs();',
].join("\n");

const source = await readFile(entry, "utf8");
const alreadyPatched = source.includes(patched);
const originalSource = alreadyPatched ? source.replace(patched, original) : source;
const sourceHash = createHash("sha256").update(originalSource).digest("hex");
const offset = originalSource.indexOf(original);
if (sourceHash !== expectedSourceHash || offset < 0 || originalSource.lastIndexOf(original) !== offset) {
  throw new Error("The Actual client bundle differs from the verified source for the weekly upload patch.");
}

if (!alreadyPatched) {
  await writeFile(entry, originalSource.replace(original, patched), "utf8");
}
