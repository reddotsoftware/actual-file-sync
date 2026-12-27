# File Sync for Actual Budget

File Sync imports CAMT.053 XML statements and ZIP archives from `data/pending/`. It moves originals to `data/done/` after successful synchronization and sends invalid files to `data/error/`. The Docker Compose service uses the official Actual Budget Node.js client to connect to your existing server.

## Setup

1. Copy `.env.example` to `.env` and set `ACTUAL_SERVER_URL` and `ACTUAL_SYNC_ID`. Find the sync ID in your budget's advanced settings in Actual. Create a budget-scoped API key under **Settings → General → Security → API keys** and set `ACTUAL_API_KEY`. For an end-to-end encrypted budget, set `ACTUAL_ENCRYPTION_PASSWORD` to the passphrase that unlocks the budget. Use single quotes around values containing `$` or `#`. [Actual API key setup](https://actualbudget.org/docs/api/#api-keys) · [Compose environment file syntax](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/#env-file-syntax)
2. Create `data/` and copy `config.example.yaml` to `data/config.yaml`. Replace the example IBAN, account name, and currency with your own mapping. Each mapped account name must identify exactly one account in the selected Actual budget.
3. Give the container write access to `data/`. On a Linux host, the container runs with UID and GID `1000:1000`. Adjust the permissions or ACL if another user owns the working directory. Both the container and whoever copies the files need access to `pending/`. The service creates `pending/`, `done/`, `error/`, and `logs/` at startup.
4. Start the service from the project directory.

```sh
docker compose up -d --build actual-file-sync
docker compose ps actual-file-sync
```

After editing `config.yaml` or `.env`, run `docker compose up -d --force-recreate actual-file-sync` to apply the changes. The `actual-cache` volume persists when you recreate the service in the same Compose project.

If you are upgrading from the earlier `file-sync` Compose project, stop the old service before starting `actual-file-sync`. Keep the existing `data/` directory and set `COMPOSE_PROJECT_NAME=file-sync` in `.env` to reuse its cache volume. If your earlier installation used a custom Compose project name, use that name instead.

### Connect to Actual

- If Actual runs on the Docker Desktop host, `http://host.docker.internal:5006` is often appropriate.
- On a Linux host, use a LAN address or DNS name that the importer can reach. Inside the container, `localhost` refers to the importer itself.
- If Actual already runs in Docker, put `compose.override.yaml` beside File Sync's `compose.yaml` to attach `actual-file-sync` to the same Docker network. This example uses an existing network named `actual-net`.

```yaml
services:
  actual-file-sync:
    networks:
      - actual-net
networks:
  actual-net:
    external: true
```

Use the Actual server's service name or network alias and its internal port in `ACTUAL_SERVER_URL`. For a server named `actual-server` listening on the default port, set the following in `.env`.

```dotenv
ACTUAL_SERVER_URL=http://actual-server:5006
```

The importer pins the Actual client to `26.12.0`. Use a compatible server version. The Compose service publishes no ports.

### Weekly snapshot upload

The image build applies a version-checked patch to Actual client `26.12.0`. The patch skips the optional weekly full-budget snapshot upload for budget-scoped API keys. Regular transaction synchronization still runs. The build checks the exact SDK bundle before applying the patch, so a client upgrade requires reviewing the patch. [Actual issue #10062](https://github.com/actualbudget/actual/issues/10062)

Files with an unconfirmed sync stay in `pending/` and are retried with the same import IDs.

## Operation

| Setting in `data/config.yaml` | Default and behavior |
|---|---|
| `settleTimeMs` | `10000` milliseconds. File size and modification time must stay unchanged for this long. |
| `logLevel` | `error`. Accepted values are `error`, `info`, and `verbose`. |
| `logRetentionDays` | `90`. JSON Lines logs rotate daily in UTC. |
| `accounts` | One `accountName` and one three-letter `currency` per IBAN. |

Copy files into `data/pending/`. The importer detects XML and ZIP by their contents. ZIP archives can contain statements in subdirectories. The importer validates the entire archive before writing to any account. Each input file and each ZIP member can be up to 64 MiB. The total uncompressed size is limited to 128 MiB, and archives can contain up to 1,000 entries. Amounts must be exactly representable as integer hundredths in Actual.

After a temporary Actual error, the file stays in `pending/`. The first retry is scheduled after 30 seconds. The delay doubles up to a maximum of 15 minutes. If an Actual operation takes more than five minutes, the container restarts and resumes processing files in `pending/`.

When a payment has a unique `AcctSvcrRef`, Actual uses it as the import ID within the destination account. If the reference is missing, is a placeholder, or is repeated within a statement, the importer uses the SHA-256 fingerprint of the XML and the payment's position. Identical XML therefore gives the same IDs. Duplicates can occur when a newly generated statement contains different XML and lacks stable bank references. The pinned Actual client skips date and amount matching when both transactions already have different import IDs. Actual skips deleted transactions when it recognizes them on reimport.

### Logs

Follow live logs with:

```sh
docker compose logs -f actual-file-sync
```

File Sync writes the same English JSON Lines entries to Docker and to `data/logs/importer-YYYY-MM-DD.jsonl`. At the default `error` level, failed attempts include the processing stage, reason, current file status and retry delay. A file moved to `error/` has a separate rejection event with the validation or mapping reason. If the log directory is unavailable, diagnostics are still available through Docker.

## Manual acceptance in a test budget

For the first test, use the fictional IBAN in `config.example.yaml`. Create the account named in the example configuration in your test budget and temporarily set `logLevel` to `info` or `verbose`. Copy the [sample statement](examples/camt053-sammelbuchung.xml) into `data/pending/`.

Verify that Actual shows two transactions, **−100 CHF** and **−50 CHF**, dated **2026-12-18** and marked `cleared`. The original file should be in `data/done/`. Copy the same XML into `data/pending/` again and verify that the budget still contains only two transactions. Delete one of them, import the same XML again, and verify that the deleted transaction stays deleted. [Specification and additional acceptance scenarios (German)](docs/specification-de.md)

## Repository contents

The example configuration and sample statement use fictional data. Keep your installation's settings, real bank statements, and logs in `data/`. Store the Actual API key in `.env`. Git ignores these local files and directories.

## License

File Sync is licensed under the [GNU General Public License, version 3 only](LICENSE) (`GPL-3.0-only`). Third-party components carry their own license notices. The Docker image includes the project license and the [Actual Budget MIT notice](licenses/Actual-MIT.txt). Its HyperFormula 3.5.0 dependency is available under GPLv3 and retains its package license notice. [HyperFormula 3.5.0 licensing](https://handsontable.com/docs/hyperformula/guide/licensing)

When distributing a built image, provide its corresponding source and preserve the applicable notices. The corresponding source includes the build files and the Actual client patch used for that image. [GPLv3, sections 5 and 6](https://spdx.org/licenses/GPL-3.0-only.html)
