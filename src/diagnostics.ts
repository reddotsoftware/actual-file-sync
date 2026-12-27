const knownErrors = new Map<string, string>([
  ["ENOTFOUND", "The server hostname could not be resolved. Check ACTUAL_SERVER_URL and the Docker network."],
  ["EAI_AGAIN", "The DNS lookup failed temporarily."],
  ["ECONNREFUSED", "The connection was refused. Check the server address, port and service status."],
  ["ECONNRESET", "The peer reset the connection."],
  ["ETIMEDOUT", "The operation timed out."],
  ["UND_ERR_CONNECT_TIMEOUT", "The connection to the server timed out."],
  ["ENETUNREACH", "The server network could not be reached."],
  ["EHOSTUNREACH", "The server host could not be reached."],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "The server uses an untrusted self-signed TLS certificate."],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "The server TLS certificate could not be verified."],
  ["CERT_HAS_EXPIRED", "The server TLS certificate has expired."],
  ["EACCES", "Access was denied. Check the container user and mounted directory permissions."],
  ["EPERM", "The filesystem denied the operation. Check permissions."],
  ["EROFS", "The filesystem is read-only."],
  ["ENOENT", "A required file or directory was not found."],
  ["ENOTDIR", "An expected directory is not a directory."],
  ["EISDIR", "An expected file is a directory."],
  ["EEXIST", "A file or directory already exists at the required location."],
  ["ENOSPC", "The filesystem has no free space."],
  ["EIO", "The filesystem reported an I/O error."],
  ["EBUSY", "The file or directory is busy."],
  ["EXDEV", "The source and destination are on different filesystems."],
  ["budget-not-found", "The budget was not found. Check ACTUAL_SYNC_ID and the API key's budget access."],
  ["missing-key", "The budget is encrypted. Check ACTUAL_ENCRYPTION_PASSWORD."],
  ["decrypt-failure", "The budget could not be decrypted. Check ACTUAL_ENCRYPTION_PASSWORD."],
  ["invalid-password", "Actual rejected the supplied credentials or budget passphrase."],
  ["token-expired", "Actual rejected the API key as invalid or expired. Check ACTUAL_API_KEY."],
  ["unauthorized", "Actual denied access. Check ACTUAL_API_KEY and its budget scope."],
  ["forbidden", "Actual denied access. Check the API key's budget scope."],
  ["unsupported-key", "Actual could not use the configured key."],
  ["old-key-style", "The budget uses an unsupported encryption key format."],
  ["out-of-sync-migrations", "The budget needs a compatible version of the Actual client."],
  ["out-of-sync-data", "The client could not load the budget with the current data version."],
  ["out-of-sync", "The local budget copy is out of sync with the server."],
  ["clock-drift", "The client and server clocks differ too much to synchronize."],
  ["budget-in-use", "The local budget is already in use."],
  ["network", "Actual could not reach the server. Check ACTUAL_SERVER_URL and the Docker network."],
  ["network-failure", "Actual could not reach the server. Check ACTUAL_SERVER_URL and the Docker network."],
  ["download-failure", "Actual could not download the budget."],
]);

export function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export function describeError(error: unknown): { reason: string; detail: string } {
  let current = error;
  let known: { reason: string; detail: string } | undefined;
  // SDK messages can contain budget names or IDs. Only emit known codes and our own text.
  for (let depth = 0; depth < 6 && typeof current === "object" && current !== null; depth++) {
    const code = "code" in current ? current.code : "reason" in current ? current.reason : undefined;
    if (typeof code === "string") {
      const detail = knownErrors.get(code);
      if (detail) {
        known ??= { reason: code, detail };
        if (code !== "network-failure" && code !== "network") return { reason: code, detail };
      }
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return known ?? { reason: "unknown_error", detail: "No recognized diagnostic code was available." };
}
