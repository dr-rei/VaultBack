# VaultBack

> A self-hosted MySQL and MariaDB backup manager for scheduled, encrypted, and verifiable database backups.

VaultBack is a web-based database backup solution for teams and administrators who need reliable backup automation under their own control. It provides a browser GUI, JSON API, scheduler, portable database client tools, storage integrations, backup history, and restore workflows in one Node.js application.

Unlike a hosted backup service, VaultBack runs on your own server and sends backup archives to destinations that you configure. It does not require a separate database server for its own control-plane data: users, schedules, encrypted connection settings, sessions, audit records, and backup history are stored in an automatically managed SQLite database.

## Why use VaultBack?

VaultBack is designed for self-hosted applications, small teams, developers, and system administrators who want a practical MySQL/MariaDB backup system without building a collection of cron jobs and shell scripts. It makes routine backup operations visible and manageable from a single interface while keeping database credentials and operational data on your infrastructure.

## Core features

- **Automated database backups:** create cron-based schedules with time zones, retry policies, overlap handling, and retention rotation.
- **Flexible backup scope:** back up every database visible to a connection or choose specific databases from a searchable, connection-grouped list.
- **Multiple archive layouts:** create a single SQL dump, one SQL file per database, or one SQL file per table inside a ZIP archive.
- **Configurable SQL inserts:** keep grouped rows in each INSERT or write one INSERT per row for smaller restore statements.
- **Compression and protection:** use GZIP or ZIP compression, optional AES-256-GCM backup-file encryption, checksums, and archive verification.
- **Local and remote storage:** deliver backups to local folders, FTP/FTPS, WebDAV/Synology, Google Drive, OneDrive, or S3-compatible storage, with a separate folder for each schedule. S3 Object Lock can be verified and used for provider-enforced COMPLIANCE retention.
- **Recovery workflows:** download verified backup files or restore them over an existing database or into a new database name.
- **Recovery Assurance:** schedule isolated restore rehearsals, record RPO/RTO evidence, inspect PITR/binlog readiness, capture raw binlog files with checksums, follow recovery runbooks, and review backup-policy findings before an incident. Automatic binlog application/PITR restore is not claimed as supported yet.
- **Resilience foundation:** keep an administrator-only registry of enrolled VaultBack installations with revocable, hashed one-time enrollment tokens.
- **Operations visibility:** monitor backup progress, live process logs, storage health, stale artifacts, active sessions, API rate-limit usage, and audit events.
- **Keyboard-accessible dialogs:** every dialog moves focus inside, keeps Tab within it, closes with Escape and returns focus to the control that opened it. A form with unsaved changes asks before Escape, a backdrop click or Cancel discards them.
- **Access control:** use administrator, operator, and viewer roles with protected administrator actions and encrypted credentials at rest.
- **Portable database tools:** use application-managed MySQL/MariaDB client utilities instead of depending on database commands installed in the operating system `PATH`.

## Security and deployment at a glance

Database and storage credentials are encrypted before they are stored. The encryption key is preserved separately from the SQLite database, so redeployments must retain both the configured `APP_ENCRYPTION_KEY` or `data/.encryption-key` and the application data directory. Production mode supports rate limiting, safer error responses, host validation, and HTTPS configuration.

VaultBack can run locally or under PM2, aaPanel, Docker, systemd, or another process supervisor. Versioned release archives and an administrator-controlled in-app update workflow are available for deployments that should not use `git pull`.

## Start here

| Goal | Recommended guide |
|---|---|
| Run locally for development | Follow [the local development quick start](#quick-start) |
| Deploy on aaPanel with PM2 | Follow [the aaPanel and PM2 deployment guide](docs/AA_PANEL.md) |
| Publish releases and update from the GUI | Follow [the release and in-app update guide](docs/RELEASES.md) |
| Deploy with Docker | Follow [the Docker deployment section](#docker-deployment) |
| Deploy on Linux with systemd | Follow [the systemd deployment section](#linux-deployment-with-systemd) |
| Understand usage restrictions | Read [the VaultBack terms of use](docs/TERMS_OF_USE.md) |
| Prepare portable database clients | Read [the portable database-tools guide](tools/README.md) |

## Documentation map

- [Main deployment and operations documentation](#deployment-requirements)
- [aaPanel and PM2 deployment guide](docs/AA_PANEL.md)
- [Versioned releases and in-app updates](docs/RELEASES.md)
- [Portable database-tools guide](tools/README.md)
- [Terms of use and third-party component notice](docs/TERMS_OF_USE.md)
- [Recovery Assurance, PITR, and resilience operations](docs/RECOVERY_ASSURANCE.md)
- [Security threat model](docs/THREAT_MODEL.md)

## Architecture and persistent data

VaultBack runs as one Node.js process:

| Component | Location | Responsibility |
|---|---|---|
| Browser GUI | `public/` | Vanilla JavaScript interface, routing, forms, live process views, and theme preferences. |
| API and scheduler | `src/` → `dist/` | NestJS/Fastify API, authentication, scheduling, backup execution, storage adapters, and migrations. |
| Control-plane database | `data/vaultback.sqlite` | Users, schedules, encrypted settings, sessions, audit records, and backup history. |
| Encryption key | `data/.encryption-key` | Automatically generated key when `APP_ENCRYPTION_KEY` is not set. |
| Local artifacts | `data/backups/` | Default local backup destination; files are ignored by Git. |
| Portable clients | `tools/` | MySQL/MariaDB command-line clients used for dumps and restores. |

The SQLite database is created and migrated automatically on startup. A separate MySQL or MariaDB server is not required for VaultBack. Connection tests and database discovery use the native `mysql2` driver; bundled command-line clients are used for logical dumps and restores.

## Quick start

For a local development or evaluation install:

~~~powershell
npm ci
Copy-Item .env.example .env
npm run build
npm start
~~~

Open [the local VaultBack application](http://127.0.0.1:3010). On first login, create the administrator, use **Settings → Database tools** to install the supported portable client pack, then follow the first-time setup flow.

For production, set a stable `APP_ENCRYPTION_KEY`, configure `APP_DOMAIN`, use HTTPS or an HTTPS reverse proxy, and run VaultBack under PM2, systemd, Docker, or another supervisor.

## Reset to first-install state

Stop the running app, then remove all VaultBack application data with:

~~~bash
npm run reset-data
~~~

The command lists the targets and asks you to type `RESET`. For unattended use, add `-- --force`:

~~~bash
npm run reset-data -- --force
~~~

It removes the SQLite control database, encrypted key file, pending imports, local backup artifacts, and temporary files. It preserves the project, dependencies, and `.env`. Use `--dry-run` to preview the targets without removing anything:

~~~bash
npm run reset-data -- --dry-run
~~~

## Reset the administrator account

If the administrator username or password is lost, stop the running app and run:

~~~bash
npm run reset-admin
~~~

The command prompts for a new username and password, then asks you to type `RESET ADMIN`. It changes only the oldest administrator account, logs out all existing sessions, turns off two-factor authentication for that administrator, and preserves database connections, schedules, storage targets, and backup history. For controlled non-interactive use, `RESET_ADMIN_USERNAME` and `RESET_ADMIN_PASSWORD` may be supplied as environment variables together with `-- --force`; avoid storing the password in shell history or permanent environment configuration.

## Feature details

- Scheduled MySQL/MariaDB backups with all-database or live database checklist selection.
- GZIP or ZIP compression, per-database and per-table ZIP layouts, selectable views, stored procedures/functions, triggers, and scheduled events, optional AES-256-GCM backup-file encryption, retention rotation, checksums, and archive/content verification.
- Local, FTP/FTPS, WebDAV/Synology, Google Drive, and OneDrive destinations. Each new schedule stores its backups in a dedicated `schedule-<schedule-id>` folder within the selected target, so separate schedules never mix their files. Existing backups created before this behavior remain supported from the target root.
- Google and Microsoft OAuth refresh-token support for unattended cloud schedules.
- Backup, protection, storage and capacity notifications through email (SMTP), Slack, Microsoft Teams, Discord, a custom HTTPS webhook or Telegram, with a test-send action. See [Notifications](#notifications).
- Storage capacity monitoring, scheduled storage health checks, stale-backup alerts, retry and overlap policies, server-side search and pagination for databases, storage targets, schedules, backup history, and users, plus per-schedule stored-backup lists, verification reports, retry actions, and safe configuration export. List queries return only the requested page, with a 25-item default and 50/100-item choices, so large installations remain responsive.
- Restore verification checks that destination databases exist and reports the restored table count. Administrators can review the paginated, tamper-evident audit log (with CSV and JSON export) and storage health status from Settings.
- Automatic retry attempts can be configured per schedule (0–10 attempts, delay 30 seconds–24 hours). Overlapping scheduled runs default to skip; choosing queue runs one pending overlap after the active run finishes.
- The encrypted disaster-recovery export includes the control-plane database, encryption key, application version, runtime metadata, and recovery instructions. Backup files remain separate and must be copied from their storage target.
- Administrator, operator, and viewer roles, plus a guided first-time setup flow. Administrators can review active sessions and per-IP API rate-limit usage, which refreshes every two seconds while the page is open. The first administrator can revoke all sessions; other administrators can revoke operator/viewer sessions only. Changing a user's password ends all of that user's sessions. Only operators and administrators can download backup archives, and each download is recorded in the audit log. `MAX_LOGIN_SESSIONS_PER_USER` can also limit concurrent logins per account.

Archive verification decrypts/decompresses the artifact and checks for recognizable SQL dump content. A run is recorded as **Archive verified** (`verificationStatus: passed`) only when every SQL file contains the end-of-dump marker (`-- Dump completed`) that the dump client writes when it finishes, and, for ZIP archives, the CRC-32 and size of every entry match the ZIP directory. A readable SQL header without the marker is recorded as **Header readable** (`header-readable`): the dump may be incomplete, the run is labelled **Unverified**, and it never counts toward verified freshness. A ZIP CRC mismatch fails the run.

After every upload, the storage adapter checks the stored copy before the run is recorded as a success: local copies compare size and SHA-256; S3 uploads always send `Content-MD5` (checked by the provider) and compare the size reported by `HeadObject`; Google Drive compares size and MD5; OneDrive compares size and SHA-256 or SHA-1 when Microsoft Graph reports one; FTP compares the `SIZE` reply and WebDAV the `getcontentlength` property from `PROPFIND`. FTP and WebDAV report no checksum, so only the size is checked there. A mismatch, or a provider that reports no size, fails the pair with a "Remote copy check failed" error; the partial remote copy may need to be removed by hand. The result is added to the run's verification message.

Backup downloads always compare the recorded SHA-256 first. Both download routes (`GET /api/runs/:id/download` and `GET /api/downloads/:id/file`) send `X-VaultBack-Verification: verified` only when that checksum matched and the archive check at backup time passed; otherwise `unverified`. `X-VaultBack-Archive-Check` carries the recorded archive check (`passed`, `header-readable`, `none`, …), and the download preparation status includes the same two fields. The GUI shows **Unverified** for such runs and warns after the download.

Restore verification runs after an administrator confirms a restore and checks destination connectivity, database existence, and table counts. `BACKUP_STALE_AFTER_HOURS` controls the default stale-backup alert threshold (26 hours).

## Deployment requirements

### Required

- Node.js 22 or newer for a native deployment.
- A writable application data directory.
- The matching MySQL or MariaDB command-line client pack:
  - `mysql`/`mysqldump` for MySQL connections.
  - `mariadb`/`mariadb-dump` for MariaDB connections.

Client tools are managed inside the application directory under `tools/`. VaultBack does not use database clients installed system-wide, found on `PATH`, or supplied through binary-path environment variables.

### Not required

- A separate database server for VaultBack.
- Redis.
- Visual Studio or a native C++ build toolchain. The control-plane database uses SQL.js.

## Choose a deployment mode

### aaPanel GUI values

After running the aaPanel install-only command, configure the Node.js project in aaPanel with these values. The project must run as `www`; do not start it as `root`.

#### PM2 Project tab (recommended)

| aaPanel field | Value |
|---|---|
| Project Name | `vaultback` |
| Node Version | Node.js 22 or newer |
| Startup File | `dist/main.js` |
| Run Directory | `/www/wwwroot/vaultback` (use your exact path and letter case) |
| Cluster | `1` |
| Memory Limit | `512 MB` or `1024 MB` |
| Auto Restart | On |
| Package Manager | `npm` |
| Do not install `node_module` | Checked when the installer already ran `npm ci` |
| Run User | `www` |

Keep the Environment Variables field empty when using `.env` in the project directory. Never paste `APP_ENCRYPTION_KEY`, database passwords, storage tokens, or other secrets into screenshots or Git. After confirming the PM2 project, use **Start** or **Restart** in aaPanel; the installer itself does not control PM2.

#### Default Project tab (alternative)

| aaPanel field | Value |
|---|---|
| Path | `/www/wwwroot/vaultback` |
| Name | `vaultback` |
| Run option | `npm start` |
| Port | `3010` (or the `PORT` value in `.env`) |
| User | `www` |
| Node | Node.js 22 or newer |

PM2 Project mode is preferred because aaPanel provides clearer restart, logs, memory, and boot-persistence controls. When aaPanel exposes a **Config File** field, select `ecosystem.config.cjs`; it writes PM2 stdout and stderr to `data/logs/vaultback-out.log` and `data/logs/vaultback-error.log`. The `data/` directory is runtime data and is ignored by Git. The updater reports progress in `data/update-status.json` and detailed updater commands in `data/logs/update.log`. With a reverse proxy, keep VaultBack bound to `127.0.0.1` and proxy the domain to the configured application port.

### Portable client deployment

VaultBack can discover client binaries inside the application directory. Use this layout:

~~~text
tools/
  mysql/
    win32-x64/bin/mysql.exe
    win32-x64/bin/mysqldump.exe
  mariadb/
    win32-x64/bin/mariadb.exe
    win32-x64/bin/mariadb-dump.exe
~~~

Use the matching `<platform>-<arch>` directory for other systems, such as `linux-x64`.

The repository does not include third-party binaries. Obtain and redistribute MySQL or MariaDB clients only under their applicable license terms. The repository includes the folder layout and placeholders; copy the matching standalone binaries into the folders before deployment. See [the portable database-tools guide](tools/README.md) and [the third-party component terms](docs/TERMS_OF_USE.md).

### Docker deployment option

The included Dockerfile provides the Node runtime and certificates. On first setup, use the guided installer to download the verified client pack into the container’s `/app/tools/` directory; no host database client is used.

## Configuration

Copy the example configuration before starting a native deployment:

~~~powershell
Copy-Item .env.example .env
~~~

Important settings:

| Variable | Default | Purpose |
|---|---|---|
| `APP_DOMAIN` | local hosts in development; required in production | Comma-separated exact hostnames accepted by VaultBack. Other `Host` headers receive `421 Host not allowed`. |
| `APP_PROTOCOL` | `http` | `http`, `https`, or `both`. `both` serves HTTPS and redirects HTTP to HTTPS. |
| `PORT` | `3010` | Main application port. For `http` or `https`, this is the selected protocol’s port. In `both` mode, HTTP uses `HTTP_PORT` and HTTPS uses `HTTPS_PORT`. |
| `HOST` | `127.0.0.1` | Bind address. Use `0.0.0.0` only when a reverse proxy or trusted network protects the port. |
| `HTTP_PORT` | `PORT` | HTTP redirect port used only by `APP_PROTOCOL=both`. |
| `HTTPS_PORT` | `3443` | HTTPS application port used only by `APP_PROTOCOL=both`. |
| `HTTPS_CERT_FILE` | unset | PEM certificate/full-chain path required for `https` or `both`. |
| `HTTPS_KEY_FILE` | unset | PEM private-key path required for `https` or `both`. |
| `DATA_DIR` | `./data` | Directory containing SQLite, the encryption key, temporary files, and default local backups. |
| `APP_ENCRYPTION_KEY` | generated automatically | Stable secret used to encrypt stored credentials. Set this explicitly in production. It stays the original key: values written before versioned keys, and `VBENC1` backup files, need it. |
| `APP_ENCRYPTION_KEYS` | unset | Optional comma-separated list of encryption keys managed by the environment. The first key encrypts new values; every key decrypts. When set, VaultBack never generates a key and **Rotate key** only re-encrypts stored credentials with the first key. List the original key too (last, if `APP_ENCRYPTION_KEY` and `data/.encryption-key` are absent). See [Encryption keys and rotation](#encryption-keys-and-rotation). |
| `DB_CLIENT_BINARY`, `DB_DUMP_BINARY`, and engine-specific binary variables | ignored | Retained only for compatibility with older `.env` files; VaultBack uses the application-managed `tools/` directory instead. |
| `ALLOW_ANY_LOCAL_PATH` | `false` | Keep `false` unless arbitrary local destination paths are intentionally required. |
| `NODE_ENV` | `development` behavior when unset | Set to `production` to enable production protections. Development exposes detailed 500-level error messages for debugging. |
| `RATE_LIMIT_PER_MINUTE` | `800` | Production only. Maximum normal API requests per client IP per minute. Login and setup use a separate limit of 10 attempts per 15 minutes in every environment. |
| `TRUST_PROXY` | unset (`false`) | Which reverse proxies may set `X-Forwarded-For`, so rate limits and audit rows see the real client address. Unset or `false` trusts no proxy (the client is the socket address). Use a comma-separated list of proxy addresses or CIDR ranges (for example `127.0.0.1` when Nginx runs on the same host), or a hop count such as `1`. `true` trusts every hop and is safe only when VaultBack cannot be reached except through the proxy. An invalid value stops startup. |
| `MFA_REQUIRED_FOR_ADMINS` | `false` | When `true`, administrators who have not enrolled in two-factor authentication can still sign in and enrol, but every administrator and operator action is refused until they do. Off by default so an upgrade never locks existing administrators out. Read on each request; a restart is not needed when it is changed in the process environment. |
| `API_TOKEN_MAX_LIFETIME_DAYS` | `90` | Longest lifetime, in days, a user may choose for an API token. Every token expires; values above `365` count as `365`. Read on each request. |
| `MAX_LOGIN_SESSIONS_PER_USER` | `0` | Maximum active login sessions per user. `0` means unlimited. When positive, the oldest sessions are removed before a new login is created. |
| `NOTIFICATION_ALLOW_PRIVATE_TARGETS` | `false` | When `true`, webhook notification providers may reach private (RFC 1918, CGNAT, IPv6 unique-local) and loopback addresses, for intranet webhooks. Link-local addresses (including cloud metadata at 169.254.169.254), unspecified, multicast and reserved addresses stay blocked. Read on each save and send. SMTP hosts are not subject to this check. |
| `NOTIFICATION_OUTBOX_RETENTION_DAYS` | `30` | Days that delivered, suppressed and superseded Notification outbox rows are kept before the hourly pruning job deletes them. Pending, retrying and dead-lettered (exhausted) rows are never pruned. Values outside 1–3650 fall back to the default. Read on each pruning pass. |
| `EXECUTION_EVENT_RETENTION_DAYS` | `90` | Days that system-written execution events (queue, attempt, incident and schedule events) are kept once the Notification outbox has read them. Events recorded for a user action (they carry an actor) and the audit log are never pruned. Values outside 1–3650 fall back to the default. Read on each pruning pass. |
| `IMPORT_BODY_LIMIT_MB` | `256` | Maximum request size, in MB, for the encrypted full import (`POST /api/settings/import/full`) only. Other routes keep Fastify's 1 MiB default. Restart VaultBack after changing it. |
| `RESTORE_SAFETY_DUMP_KEEP` | `3` | Number of restore safety dumps kept per destination connection and database set under `DATA_DIR/safety-dumps/`. Older ones are deleted after a new safety dump is verified. Values below 1 fall back to the default; the maximum is 100. |
| `SWAGGER_ENABLED` | `false` | Set to `true` only when an administrator needs the protected OpenAPI UI at `/api/docs`. It is disabled by default. |
| `UPDATE_MANIFEST_URL` | GitHub release feed | Optional HTTPS URL for a custom `latest.json` release manifest. Leave unset to use the public VaultBack release feed. |
| `UPDATE_CHANNEL` | `stable` | Release channel label shown in the administrator update panel. |
| `UPDATE_PM2_APP` | unset | PM2 process name used by the in-app updater. Set this to `vaultback` for aaPanel/PM2 deployments. |
| `UPDATE_PUBLIC_KEY` | unset | Ed25519 public key (PEM, base64 SPKI or base64 raw 32 bytes) that must have signed the update manifest. Overrides the key shipped in `scripts/release-keys/update-public-key.pem`. With no key configured anywhere, in-app updates are refused. |
| `UPDATE_PUBLIC_KEY_FILE` | unset | Path (relative to the application folder) to a PEM file with the update public key, used when `UPDATE_PUBLIC_KEY` is unset. |
| `UPDATE_SIGNATURE_URL` | manifest URL + `.sig` | HTTPS URL of the detached manifest signature (base64). |
| `UPDATE_ARTIFACT_HOSTS` | unset | Extra hostnames, separated by commas, allowed to serve release archives. By default the archive must come from the manifest host. |

For direct HTTPS, set `APP_PROTOCOL=https`, `PORT` to the HTTPS port, and provide the certificate and private-key files. For `APP_PROTOCOL=both`, VaultBack serves HTTPS on `HTTPS_PORT` and returns a permanent redirect from `HTTP_PORT`; it does not serve the GUI over plaintext HTTP. With a reverse proxy, keep `APP_PROTOCOL=http`, bind VaultBack to localhost, and terminate TLS at the proxy.

Login (both steps) and setup requests always use the authentication bucket (10 attempts per client IP per 15 minutes), in every environment. Unauthenticated attempts to open `/api/events` use their own bucket (30 per minute per client IP), so they cannot use up the login allowance. Static frontend files are never rate-limited. In production, normal API requests also use `RATE_LIMIT_PER_MINUTE`. Behind a reverse proxy, set `TRUST_PROXY` to the proxy's address; otherwise every client shares the proxy's bucket.

Each account also locks after 5 failed logins: the first lock lasts 1 minute and each further failure after a lock doubles it, up to 60 minutes. A successful login resets the count, and failures older than 24 hours are forgotten. While locked, even the correct password is refused. The login error is the same for a wrong password, an unknown username and a locked account, so it does not reveal which usernames exist, and unknown usernames take the same bcrypt time. Administrators see **locked until** in the user list and can clear a lock with **Unlock** (`POST /api/auth/users/:id/unlock`). Login success, login failure (with the attempted username and client IP, never the password), lockouts, unlocks and logout are written to the audit log as `auth.login`, `auth.login_failed`, `auth.account_locked`, `auth.account_unlocked` and `auth.logout`. The administrator-only Sessions & security page displays the current per-IP usage, remaining quota, reset time, and active sessions. Production 500-level responses always return `Internal server error`; the full error is logged by the server. Restart VaultBack after changing these values.

The first administrator can change `NODE_ENV` from **Settings → Environment**. The selected value is written to `.env` and can be saved for the next restart or applied immediately through the configured supervisor. The `.env` value is authoritative for VaultBack, so a stale `NODE_ENV` saved in a PM2 environment does not override the GUI selection. Production mode requires `APP_DOMAIN` and enables rate limiting plus sanitized 500-level responses; development mode is intended for trusted troubleshooting only.

Live operational data uses the authenticated server-sent event stream at `/api/events`, not a repeating browser API poll. The stream is excluded from the normal API bucket after session authentication, is limited to three connections per session and five per user (a new stream closes the same user's oldest one; users behind a shared proxy never close each other's streams), sends heartbeats, and automatically closes when the session is revoked. Operators and viewers receive only process, backup-run, and storage-health topics; administrator-only sessions, per-IP rate-limit usage, and update topics are filtered at the server. Raw process output (the log lines of a running backup, which can contain hostnames, paths and client error text) is sent to administrators only; operators and viewers see the process status and stage, and `GET /api/processes` follows the same rule. If aaPanel/Nginx is used, disable proxy buffering for the VaultBack location so events are delivered immediately.

### Two-factor authentication

Every user can turn on time-based one-time passwords (TOTP, RFC 6238: SHA-1, 6 digits, 30-second steps) under **Settings → Security**. There is no QR code: enter the setup key in an authenticator app by hand, or open the `otpauth://` link on a device that has one. Enrolment needs the current password, then a code from the app; VaultBack then shows ten single-use recovery codes **once**. Store them offline. The TOTP secret is encrypted with the application encryption key, and recovery codes are stored only as scrypt hashes.

With two-factor authentication on, sign-in has two steps. The password step returns a pending-login token instead of a session (valid for 5 minutes and 5 code attempts, kept in server memory, so a restart asks for the password again); the second step takes a code from the app or an unused recovery code. Codes are accepted one 30-second step early or late, and a code that was already used is refused. Wrong codes count towards the same per-account lockout as wrong passwords.

Administrators without two-factor authentication see a prompt at the top of every page. Set `MFA_REQUIRED_FOR_ADMINS=true` to enforce it: such administrators can still sign in and enrol, but administrator and operator actions are refused until they do. A user turns their own two-factor authentication off with their password and a current code or a recovery code; turning it off and on again also issues a new set of recovery codes. If a user loses their device and their recovery codes, the primary administrator can use **Reset 2FA** in the user list, which clears the secret and the recovery codes and ends that user's sessions. If the primary administrator loses both, there is no in-app reset: run `npm run reset-admin` on the server.

Routes: `POST /api/auth/login` (returns `{ mfaRequired: true, mfaToken }` without a cookie for enrolled accounts), `POST /api/auth/login/mfa`, `GET /api/auth/mfa`, `POST /api/auth/mfa/enrol`, `POST /api/auth/mfa/confirm`, `POST /api/auth/mfa/disable`, and `POST /api/auth/users/:id/mfa/reset` (primary administrator only). Audit actions: `auth.mfa_enrolment_started`, `auth.mfa_enrolment_failed`, `auth.mfa_enabled`, `auth.mfa_challenge`, `auth.login` (with `mfa: "totp"` or `"recovery_code"`), `auth.login_failed` (reason `bad_mfa_code`), `auth.mfa_recovery_code_used` (with the remaining count), `auth.mfa_disabled`, `auth.mfa_disable_failed` and `auth.mfa_reset`. No secret, code or recovery code is ever written to the audit log.

### API tokens

Automation (CI jobs, monitoring, scripts) uses API tokens instead of a browser session. Any user creates tokens for themselves under **Settings → Security → API tokens** with a name, a scope, an expiry and their current password. The token (`vbt_` followed by 43 characters) is shown once; VaultBack keeps only its SHA-256 and the first 12 characters for display. Send it as a header:

```bash
curl -H "Authorization: Bearer vbt_..." https://vaultback.example.com/api/jobs
```

- **Scopes:** `read` acts as a viewer (no writes at all), `operate` as an operator (run backups, restores and other operator actions), `admin` as an administrator. A user can only choose scopes up to their own role, and a token never exceeds its owner's *current* role: demoting the owner lowers every token at once. `MFA_REQUIRED_FOR_ADMINS` applies to `admin` tokens of administrators without two-factor authentication.
- **No CSRF token** is needed with a bearer token (browsers never attach an `Authorization` header cross-site). Browser sessions still need the CSRF header for every write.
- **Not allowed with a token:** user, session, two-factor and token management, the full export and import, and the live event stream (`/api/events`); these need a signed-in browser session and answer `403`. Automation polls instead of streaming.
- **Expiry and revocation:** every token expires after 1 to `API_TOKEN_MAX_LIFETIME_DAYS` days (default 90). Owners revoke their own tokens; administrators revoke other users' tokens, and only the first administrator revokes another administrator's. Changing a user's password revokes all of that user's tokens, and deleting a user deletes them. A revoked, expired or unknown token gets `401 Invalid, expired or revoked API token`. Tokens are left out of the encrypted full export, and an import clears them, so re-create them after a migration. Each user can hold at most 25 active tokens.
- **Audit:** creation, failed creation (wrong password), revocation and the first use in every 5-minute window (`auth.token_used`, which also updates the last-used time and IP shown in the list) are audited, as is every use of a revoked or expired token (`auth.token_rejected`, at most once per 5 minutes per token). Audited routes called with a token record its ID as `apiTokenId`. Token values and passwords are never logged.

Routes: `GET /api/auth/tokens` (your tokens; every user's for administrators), `POST /api/auth/tokens` (`{ name, scope, expiresInDays, password }`, returns the token once), `POST /api/auth/tokens/:id/revoke`. `GET /api/auth/me` called with a token returns the effective role, `authType: "api_token"`, `tokenScope` and `csrfToken: null`.

### Notifications

Settings, Notifications (administrators) configures one active provider at a time:

| Provider | Destination | Payload | Timeout |
| --- | --- | --- | --- |
| Email (SMTP) | SMTP host, port, sender and up to 20 recipients | Plain-text mail, subject `VaultBack: <event>` | 15 s connect and greeting, 20 s socket |
| Slack | Incoming webhook URL | `{ text }` | 10 s |
| Microsoft Teams | Workflows (or legacy connector) webhook URL | Adaptive Card 1.4 message | 15 s |
| Discord | Webhook URL | `{ content }`, mentions disabled | 10 s |
| Custom webhook | Any HTTPS URL, optional bearer token | `{ event, title, message, service: "vaultback" }` | 10 s |
| Telegram | Bot token and chat ID | Bot API `sendMessage` | 10 s |

- **SMTP security:** implicit TLS (port 465), STARTTLS (required, port 587, the default) or no TLS. Without TLS the alert text travels in plain text, the UI shows a warning, and a user name or password is refused. Certificates are always validated, with TLS 1.2 or later. The SMTP password is stored encrypted with the rest of the notification settings and is never returned by the API.
- **Webhook safety:** webhook URLs must use HTTPS, must not contain credentials, and must resolve only to public addresses, checked when settings are saved and again on every connection (every resolved address is checked, so DNS rebinding is refused). Redirects are never followed; a 3xx answer counts as a failed delivery. The bearer token is sent only to the custom webhook provider. Set `NOTIFICATION_ALLOW_PRIVATE_TARGETS=true` for intranet webhooks.
- **Saved secrets:** webhook URLs, bot tokens and the SMTP password are write-only. Leave a field blank to keep the saved value while the provider is unchanged.
- **Unknown providers** are rejected (`400`); nothing falls back to Discord.
- **Redacted errors:** provider errors become a fixed message plus a code (for example `Notification provider returned HTTP 401` or `Notification delivery failed (EAUTH)`); provider response bodies are discarded. Storage health alerts name the target and an error code, never the provider's error text, and URLs, tokens and `key=value` secrets are removed from every outgoing alert.
- **Test notification:** `POST /api/settings/notifications/test` (administrator, CSRF, audited as `settings.notifications.test`) sends a test message through the saved provider with the same adapter, address checks and redaction as real alerts, even while notifications are off. Save changes first.
- **Every alert goes through the Notification outbox:** backup, restore, rehearsal, PITR, storage-health and capacity alerts are all recorded as outbox rows and delivered by the outbox worker, with up to five attempts (delays of 1, 5, 15 and 60 minutes). Settings, Notifications lists the delivery evidence. Whether an event is enabled is checked when it is delivered.
- **Cooldown:** repeated storage-failure and capacity alerts are recorded at most once an hour per target. While one is pending no second one is recorded; the hour starts only when the outbox delivers it. After a dead-lettered alert the next check records a new one.
- **Event types:** besides the backup events, `restore_failed` (an operator restore that started and then failed; on by default), `restore_success` (an operator restore that completed and verified; off by default), `rehearsal_failed` (a failed artifact rehearsal, PITR rehearsal or scheduled recovery test; on) and `pitr_gap` (binlog coverage changed into a gap; on) have their own preferences. A restore refused before it changed anything is not alerted, and restore alerts no longer use the `backup_success` preference. These alerts carry names, IDs and an error code, never the error text.
- **Bad events and infrastructure errors:** an execution event or outbox payload that cannot be parsed is dead-lettered at once (`exhausted`, `Invalid persisted notification event` or `Invalid notification payload`) without blocking later rows. Any other error while turning an event into an alert leaves a `retrying` row that is processed again with the same backoff, up to five attempts.
- **Schedules that cannot be queued:** a schedule whose due run cannot be queued is retried every minute. The first two failures each write a `schedule_enqueue_failed` event; the third puts the schedule in an error state (`enqueueErrorAt` and `enqueueFailureCount` in the schedule API, a **QUEUE ERROR** tag in Schedules), writes one `schedule_enqueue_error` event and sends one `backup_failed` alert. Later failures are only counted. The next successful enqueue clears the state and sends one `backup_recovered` alert.
- **Retention:** an hourly job deletes delivered, suppressed and superseded outbox rows after `NOTIFICATION_OUTBOX_RETENTION_DAYS` (default 30) and system-written execution events after `EXECUTION_EVENT_RETENTION_DAYS` (default 90). Execution detail timelines lose those older events. Audit rows, events recorded for a user action, and pending, retrying or dead-lettered outbox rows are never pruned. The job writes the database only when it has something to delete, because sql.js writes the whole database file on every change.
- The hidden `backup_retry` preference was removed: no event ever used it. Requests that still send it are accepted and the value is ignored.

Routes: `GET /api/settings/notifications`, `POST /api/settings/notifications`, `POST /api/settings/notifications/test`.

### Operations and API diagnostics

- `GET /api/health` is an unauthenticated liveness check for supervisors and reverse proxies.
- `GET /api/health/ready` is an unauthenticated readiness check. It verifies SQLite access, encryption-key health, and critical disk capacity, and returns only `{"status":"ok"}` (200) or `{"status":"error"}` (503). Component details are not exposed publicly; administrators see them in the GUI.
- `GET /api/health/details` remains an authenticated diagnostic endpoint for the GUI and includes dependency/tool details.
- `GET /metrics` serves Prometheus metrics (text exposition format 0.0.4). It requires an API token sent as `Authorization: Bearer vbt_...`; a **read** scope token is enough (a signed-in browser session also works). Create the token for a dedicated viewer account and rotate it before it expires; there is no separate metrics secret. Metrics: `vaultback_build_info`, `vaultback_execution_queue_depth` and `vaultback_execution_pairs{status}`, `vaultback_protection_pairs{freshness}`, `vaultback_protection_stale_pairs`, `vaultback_protection_missed_start_pairs`, `vaultback_protection_long_running_pairs`, `vaultback_open_incidents{kind}`, `vaultback_notification_outbox{status}` (pending, retrying, exhausted), `vaultback_pair_last_verified_age_seconds{schedule_id,connection_id,storage_target_id}` (only pairs with a verified artifact for the current configuration), `vaultback_schedule_info{schedule_id,name}`, `vaultback_restores_total{result}` (operator restores from the audit log), `vaultback_rehearsals_total{kind,result}` (artifact, PITR and scheduled recovery tests) and `vaultback_metrics_pair_series_truncated`. Per-pair and per-schedule series are capped at 500. Counters are derived from stored history, so they can drop if that history is deleted. Example scrape job:

  ~~~yaml
  - job_name: vaultback
    metrics_path: /metrics
    scheme: https
    authorization: { type: Bearer, credentials_file: /etc/prometheus/vaultback-token }
    static_configs: [{ targets: ['vaultback.example.com'] }]
  ~~~
- Every request receives an `X-Request-Id` response header. Include that value when correlating a user-visible error with server logs.
- Set `SWAGGER_ENABLED=true` temporarily to expose administrator-only API documentation at `/api/docs`. The docs and JSON document endpoint return `404` to unauthenticated or non-administrator callers; disable the setting again after troubleshooting.

The global validation pipe transforms supported values, rejects unknown fields, and validates DTO-backed write requests. In production, validation and 500-level responses intentionally avoid returning internal implementation details.

### Versioned releases and in-app updates

The server checks for new releases every 15 minutes and broadcasts update status to authenticated administrator browsers over the event stream. The browser no longer polls the update endpoint on a timer.

This server-side check supersedes the legacy browser-tab polling wording in older deployment notes below.

Release builds are published as versioned archives rather than Git working trees. The administrator can open **Settings → Software updates** to check the HTTPS release manifest, review the changelog for every release newer than the installed version, and install the latest verified package. After login, VaultBack checks for updates automatically and repeats the check every 15 minutes while the browser tab is visible. When a newer release is found, an update indicator appears in the global top bar and links directly to the Software updates section. The updater verifies the manifest artifact URL and SHA-256 checksum, preserves `data/`, `.env`, and `tools/`, runs `npm ci --omit=dev`, restarts the configured PM2 process, and checks the health endpoint. A failed install is rolled back to the previous application files. Configure `UPDATE_PM2_APP=vaultback` for aaPanel/PM2; the updater also falls back to `vaultback` when this variable is omitted. A plain `npm start` process cannot relaunch itself after the graceful shutdown. See [docs/RELEASES.md](docs/RELEASES.md) for the release server, manifest format, release-history field, GitHub Actions workflow, and migration precautions.

Updates are signed. The server accepts a release manifest only when its detached Ed25519 signature (`latest.json.sig`, base64) verifies with a pinned public key: `UPDATE_PUBLIC_KEY`, `UPDATE_PUBLIC_KEY_FILE`, or the key shipped with the release in `scripts/release-keys/update-public-key.pem`. **If no public key is configured, checks and installs are refused** with a message in **Settings → Software updates**; use the release install scripts instead. The release archive must come from the manifest's host (or a host listed in `UPDATE_ARTIFACT_HOSTS`), and the archive URL and SHA-256 used for the install are taken from the signed manifest again at install time. A lock file (`DATA_DIR/update.lock`) allows one update at a time; a second install request gets `409 Conflict`. A lock is cleared automatically after two hours, or after five minutes when its process on the same host has exited. The update script runs with a minimal environment (path, home, temp, locale, `PM2_HOME`, proxy and CA variables): credentials and encryption keys are not passed to it, and PM2 restarts the application with its own saved environment (no `--update-env`). See `docs/RELEASES.md` for generating the signing key pair.

For a new aaPanel install or a server-side upgrade without Git, use the aaPanel-specific install-only bootstrap. It installs files as `www` and leaves PM2 under aaPanel GUI control:

~~~bash
curl --fail --location --proto '=https' --tlsv1.2 \
  https://raw.githubusercontent.com/dr-rei/VaultBack/main/scripts/install-aapanel.sh \
  | sudo bash -s -- /www/wwwroot/vaultback
~~~

Windows administrators can download and run `scripts/install-release.ps1` from PowerShell. The general installer downloads the latest platform archive, verifies SHA-256, preserves `data/`, `.env`, and `tools/`, installs production dependencies, and starts or restarts PM2. Node.js 22+, PM2, and the platform's standard archive tools are still required; first-time `.env` and database-tool setup remain separate configuration tasks. Review the script or pin its URL to a reviewed release tag when required by deployment policy.

### Restarting from the GUI

Administrators can open **Settings** and choose **Restart application**. VaultBack returns an accepted response, waits briefly, and then sends itself `SIGTERM` for a graceful shutdown. The button is therefore a supervisor-triggered restart, not a self-relaunching Node process. It works with the included PM2 configuration, aaPanel/PM2, Docker with `--restart unless-stopped`, or systemd with `Restart=on-failure`. A plain `node dist/main.js` or `npm start` process will stop and must be started again manually if no process manager is supervising it. Do not use the control during an active backup. After the request, the page polls `/api/health` and reloads only once it has seen the server stop and answer again; if that does not happen within 120 seconds it says so and leaves the page in place (**Save and restart** under **Settings → Environment** uses the same wait).

Generate a stable encryption secret with:

~~~powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
~~~

Then place the result in `.env`:

~~~env
APP_ENCRYPTION_KEY=replace-with-the-generated-value
~~~

Do not configure Laragon or other operating-system client paths. The bundled tools are selected from the application directory:

~~~text
tools/mariadb/win32-x64/bin/mysql.exe
tools/mariadb/win32-x64/bin/mysqldump.exe
~~~

On first setup, open **Settings → Database tools** and choose **Set up database tools**. The verified package is downloaded into `tools/mariadb/<platform>-<arch>/`; operating-system installations and `PATH` entries are ignored.

VaultBack passes `--no-defaults` to managed MySQL/MariaDB commands. This prevents incompatible entries in global option files from overriding values entered in the GUI.

## Export and migration

Open **Settings** as an administrator.

- **Export safe configuration** downloads a readable JSON file containing connection, storage-target, and schedule metadata without passwords, tokens, storage settings, or encrypted secret values. It is a reference only: VaultBack has no import for it. To move a workspace with its credentials, use the encrypted full export.
- **Export encrypted package** creates a password-protected JSON package (format version 3) containing the VaultBack SQLite control-plane database and **every encryption key**, including retired ones. Anyone with the package and its password can read every saved database password, storage credential and notification secret and decrypt your encrypted backup files. The export password must contain at least 16 characters; the package key is derived with scrypt (N=2^17, r=8, p=1, 128 MiB) and the package is sealed with AES-256-GCM. Sessions and API tokens are never included. Keep this package and password separate from each other, and delete copies you no longer need.
- **Import encrypted package** uploads the package and stages it for the next restart. Only the first administrator can import, and must re-enter their own current password and type `REPLACE CONFIGURATION`; the server checks both, and a wrong current password is refused and audited as `config.full_import_rejected`. The package is not bound to the exporting instance, so it can be imported on a fresh host for disaster recovery. Requests to this route may be up to `IMPORT_BODY_LIMIT_MB` (256 MB by default); every other route keeps the 1 MiB default. The exported database never contains sessions. Before staging, VaultBack checks the packaged database's integrity, checks that the package keys decrypt every encrypted value in it (a package whose keys cannot read its own credentials is refused), removes any session it contains (packages from older versions may carry them) and adds an audit record of the import. Version 1 and 2 packages from older releases still import with their original 12-character password rule. When the import is applied at startup, the current key files are first copied to `data/key-backups/`, then replaced by the package keys (`data/.encryption-key` for the original key, `data/.encryption-keyring.json` for the others). After the success message, stop and start VaultBack, then sign in using the users contained in the imported database.

The encrypted package migrates VaultBack configuration, users, schedules, notification settings, encrypted database/storage credentials, audit history, and backup-run history. It does not include local backup artifacts under `data/backups`; copy those separately or download them from their configured storage destination. If the destination server sets `APP_ENCRYPTION_KEY` or `APP_ENCRYPTION_KEYS`, those keys decrypt in addition to the imported ones, but the environment decides which key is active; remove them unless they match the source installation.

Never email or upload an encrypted package together with its password. A wrong password is rejected without staging an import. The running database is never replaced immediately; the staged files are applied only during application startup.

## Restoring a backup

Open **Backup history** and choose **Restore** on a successful backup. Restore is administrator-only. Select the destination database connection, then choose one of these modes:

- **Restore as a new database name** (the default): available when the backup contains exactly one database. Enter a name using letters, numbers, and underscores. The name must not exist on the destination; VaultBack refuses the restore if it does and never writes into an existing database in this mode.
- **Restore original database names**: overwrites the dump’s original database names. You must type the target database name (several names separated by commas), and the server checks it. Overwrite is refused when the destination is the source connection the backup was taken from (the same connection, or another connection with the same host and port); restore as a new name there instead. Use this only after confirming the destination and taking a current backup.

Before restoring, run the **preflight** in the restore dialog. **Restore backup** stays disabled until the preflight passes for the selected destination and mode; changing either requires a new preflight. The preflight changes nothing and reports:

- whether each target database exists on the destination, with its size and table, view, routine, trigger and event counts;
- free space under `DATA_DIR` against at least the artifact size plus the expected safety dump size. The destination server's own free disk space cannot be measured over a database connection, so the preflight shows it as a warning to check on the server;
- the artifact checksum status (the SHA-256 recorded at backup time, which the downloaded artifact is compared with before any change) and the archive check recorded at backup time;
- the table and view objects the backup recorded, which are checked after the restore.

The server runs the same preflight at the start of every restore and refuses the restore if any check fails, for example a new-name target that already exists, an overwrite of the source server, a backup without a recorded SHA-256, or too little local free space. A target named in an overwrite that does not exist yet is a warning, not a failure: the restore creates it (needed to restore a multi-database backup onto an empty server). The API is `POST /api/runs/:id/restore/preflight` with `connectionId`, `mode` and, for `new`, `databaseName`; it is administrator-only, like restore.

**Safety dump before overwrite.** Before an overwrite of databases that already exist on the destination, VaultBack dumps them with the bundled dump client, checks that the dump is complete (it must end with the dump client's end-of-dump marker) and stores it gzip-compressed under `DATA_DIR/safety-dumps/<destination connection id>/<databases>/safety-<timestamp>-<id>.sql.gz` with a `.json` file holding its SHA-256, size, databases and the backup run. If the safety dump fails or cannot be verified, the overwrite does not start. VaultBack keeps the newest `RESTORE_SAFETY_DUMP_KEEP` (default 3) safety dumps per destination and database set. The location is recorded in a `safety_dump` entry of the run's verification report, in the restore response, in the failure record of a failed attempt and in the `backup.restore` audit row. Safety dumps contain production data in plain SQL (file mode 0600): protect `DATA_DIR` accordingly, and copy a safety dump elsewhere if you need it longer than the retention rule keeps it. To roll back an overwrite, restore the safety dump with the bundled client, for example `gunzip -c <file>.sql.gz | mysql --host=... --user=...`.

The restore process downloads the artifact from its configured storage target, decrypts/decompresses it when required, and passes it to the selected bundled MySQL/MariaDB client. It does not modify the source database connection. Always test a restore on an isolated server before relying on disaster recovery.

The API (`POST /api/runs/:id/restore`) requires `mode` (`new` or `overwrite`); a missing or unknown mode is rejected. An overwrite request carries the typed name in `confirmDatabaseName`; the former `overwriteConfirmed` flag is no longer accepted.

If a restore fails, VaultBack drops every database that attempt created and never drops a database that existed before it started. A failed overwrite can leave a pre-existing database partially restored; the error says so. If cleanup itself fails, the error and the run's verification report keep a cleanup warning. Each failed attempt adds a `restore` entry with status `failed` to the run's verification report, and every restore attempt is audited as `backup.restore` with the actor, run, destination, mode, databases and result (`succeeded`, `failed` or `rejected`).

### Backup layouts

Schedules support three layouts:

- **Single SQL file** keeps the original `.sql`, `.sql.gz`, or optional `.zip` artifact behavior.
- **One SQL file per database** creates a ZIP containing `DatabaseName/DatabaseName.sql` for every selected or visible database.
- **One SQL file per table** creates a ZIP containing `DatabaseName/TableName.sql` for every base table in every selected or visible database. In the schedule form, you can also include views, stored procedures/functions, triggers, and scheduled events. Selected non-table objects are written to `DatabaseName/_database-objects.sql` after the table files so restore can create dependent objects after their tables exist. Indexes are included automatically in each table definition.

The split layouts always use ZIP compression. Single-file and per-database layouts include the standard database objects automatically. ZIP backups can be downloaded, verified, and restored through the normal Backup history workflow. Existing schedules keep their previous object-selection behavior until edited.

The **SQL INSERT style** schedule option applies to all three layouts. **Grouped rows** is the default and preserves existing schedules. **One row per INSERT** tells the bundled dump tool to use `--skip-extended-insert`, reducing the size of each SQL statement during restore. It usually creates larger backup files and can make a full restore slower because the server executes more statements. Changing the option affects future backups; existing backup files keep their original format.

### Backup folder layout

Every newly completed backup is placed below a schedule-specific folder on every storage type:

```text
<configured target>/<schedule-id folder>/<backup filename>
```

For local storage this is a real subdirectory. FTP/FTPS and WebDAV/Synology receive the same remote subdirectory, while Google Drive and OneDrive receive a schedule folder below the configured parent folder. The folder uses the immutable schedule ID rather than the editable display name, preventing collisions when names are duplicated or changed. Rotation is scoped to that folder. Older run records without a folder marker continue to use their original target-root location.

**Retention.** After a successful upload, VaultBack keeps the schedule's retention count of successful runs for that connection, target and folder, and deletes the artifacts of older runs. Runs are ranked by a database sequence recorded at upload (`artifact_sequence` on `backup_runs`; older rows without it rank by their recorded finish time), not by filename or the host clock, so a clock change cannot make a new backup look older. The run just recorded is never deleted. Retention works from recorded runs, so it still covers runs made before a filename-prefix change, and it never deletes files VaultBack did not record. Each confirmed deletion marks its run `expired`. When retention is skipped (an S3 Object Lock target) or stops on an error, the run carries a warning instead of reporting that nothing needed removal; on Object Lock targets, remove expired objects with a bucket lifecycle rule. Runs in a folder of a connection that was removed from the schedule, or in the target root from before schedule folders, are not pruned automatically.

## Windows deployment with Laragon

These steps assume the project is located at `C:\vaultback`.

### 1. Verify the client tools

In PowerShell:

~~~powershell
Get-Command mysql
Get-Command mysqldump
~~~

If they are not found, use **Settings → Database tools** to install the supported portable pack, or copy a licensed matching client pack into the application-managed `tools/` layout. Binary-path variables from older configurations are ignored.

### 2. Install application dependencies

~~~powershell
Set-Location C:\vaultback
npm ci
~~~

Use `npm install` instead when there is no lockfile or when adding dependencies during development.

### 3. Create production configuration

~~~powershell
Copy-Item .env.example .env
notepad .env
~~~

Set a stable `APP_ENCRYPTION_KEY` and the desired `HOST`. Database client paths are intentionally ignored; VaultBack uses its application-managed tools directory for dump and restore operations.

### 4. Build and start

~~~powershell
npm run build
$env:NODE_ENV='production'
npm start
~~~

Open [the local VaultBack URL](http://127.0.0.1:3010).

The process must remain running for schedules to execute. For a permanent Windows deployment, run the process through a service manager such as NSSM or Windows Task Scheduler. Configure the working directory as the project directory and run `node dist/main.js` with the same environment variables as `.env`.

### 5. Verify dependencies

Open:

~~~text
http://127.0.0.1:3010/api/health
~~~

The response includes the detected client and dump-tool status. In **Settings → Database tools**, each MySQL/MariaDB pair is checked with `--no-defaults --version` and shown as **Working fine**, **Missing**, or **Corrupt or not responding**. Administrators can refresh the check. On supported hosts, **Repair and redownload tools** removes only VaultBack’s platform-specific portable directory and downloads a fresh checksum-verified package; system installations and paths configured in `.env` are never removed.

## Linux deployment with systemd

Install Node.js 22+, the client package, and the application under `/opt/vaultback`:

~~~bash
sudo mkdir -p /opt/vaultback
sudo chown "$USER" /opt/vaultback
cd /opt/vaultback
npm ci
npm run build
npm prune --omit=dev
cp .env.example .env
chmod 600 .env
~~~

Create `/etc/systemd/system/vaultback.service`:

~~~ini
[Unit]
Description=VaultBack database backup control plane
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/vaultback
EnvironmentFile=/opt/vaultback/.env
ExecStart=/usr/bin/node /opt/vaultback/dist/main.js
Restart=on-failure
RestartSec=5
User=vaultback
Group=vaultback
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/opt/vaultback/data

[Install]
WantedBy=multi-user.target
~~~

Create the service account, grant it access to the application and data directories, then start the service:

~~~bash
sudo useradd --system --home /opt/vaultback --shell /usr/sbin/nologin vaultback
sudo chown -R vaultback:vaultback /opt/vaultback
sudo systemctl daemon-reload
sudo systemctl enable --now vaultback
sudo systemctl status vaultback
~~~

Put a reverse proxy with HTTPS in front of VaultBack rather than exposing the Node port directly to the internet.

## Docker deployment

Build after compiling the application:

~~~bash
npm ci
npm run build
docker build -t vaultback:latest .
~~~

Create a persistent volume and run the container:

~~~bash
docker volume create vaultback-data
docker run -d \
  --name vaultback \
  --restart unless-stopped \
  -p 127.0.0.1:3010:3010 \
  -e NODE_ENV=production \
  -e HOST=0.0.0.0 \
  -e PORT=3010 \
  -e DATA_DIR=/app/data \
  -e APP_ENCRYPTION_KEY="replace-with-a-stable-secret" \
  -v vaultback-data:/app/data \
  vaultback:latest
~~~

The image does not depend on a host database client. Use the guided installer after first login, or place licensed binaries under `/app/tools/` before building the image.

Check the container:

~~~bash
docker logs -f vaultback
docker inspect -f '{{.State.Status}}' vaultback
~~~

Do not publish the container directly to the public internet. Use an HTTPS reverse proxy and restrict access to the admin UI.

## First-time setup

1. Open the application URL.
2. Create the first administrator with a password of at least 12 characters.
3. If the dependency banner reports missing tools, choose **Set up database tools**. On supported Windows x64 and Linux x64 hosts, the guided installer downloads the official MariaDB Community client archive, verifies its published SHA-256 checksum, extracts the client and dump tools into the ignored `tools/` directory, and rechecks readiness. These tools are used for dumps and restores; connection tests and database discovery use the native Node driver. No database server is installed and no saved credential is included in the download request. Unsupported hosts should follow [the portable database-tools guide](tools/README.md) and place licensed binaries inside the application `tools/` directory; operating-system tools are not used.
4. Open **Settings → Database tools** to review the live status of both client pairs. If a portable tool becomes incomplete or stops responding, an administrator can confirm **Repair and redownload tools**. Repair affects only `tools/mariadb/<platform>-<arch>/`; it does not touch native binaries or `.env` paths.
5. Open **Databases** and add the MySQL/MariaDB connection credentials.
6. Use **Test connection**. A connection is not saved until the test succeeds.
7. Open **Storage targets** and add a local, FTP/FTPS, WebDAV/Synology, Google Drive, or OneDrive destination.
8. Open **Schedules** and choose the database connection and storage target.
9. Choose **All databases** or **Selected databases**. Selected mode loads a checklist from the live database connection.
10. Choose a backup layout and configure cron expression, timezone, compression, filename prefix, retention count, and database-object options. The per-table layout creates one SQL file per base table inside the ZIP and can add views, stored procedures/functions, triggers, and scheduled events in a separate database-objects file.
11. Save the schedule and use **Run now** for an initial backup test.
12. Confirm the artifact exists at the destination and inspect **Backup history**.

Use `127.0.0.1` for a local database server. Do not use `0.0.0.0` as a database destination; it is a server bind address, not a normal client address.

## Redeployment and migration

The following files are the persistent application state:

~~~text
data/vaultback.sqlite       # encrypted configuration, users, schedules, history
data/.encryption-key        # generated encryption key when APP_ENCRYPTION_KEY is not set
data/.encryption-keyring.json  # keys generated by key rotation (active and retired)
data/key-backups/           # copies of the key files taken before each rotation or import
data/backups/               # local backup artifacts, if local storage is used
.env                        # deployment settings and optional stable key
~~~

Before redeploying:

1. Stop the old application process.
2. Back up the complete `data/` directory and `.env`.
3. Deploy the new application code and run `npm ci` or rebuild the image.
4. Restore the existing `data/` directory to the same `DATA_DIR`.
5. Restore the same `APP_ENCRYPTION_KEY`, if one was configured.
6. Start the new version and sign in with the existing administrator.
7. Verify connections, storage targets, schedules, and recent history.
8. Run one test backup before removing the old deployment.

Never copy `vaultback.sqlite` without also preserving `.encryption-key` and `.encryption-keyring.json`. Without the same keys, encrypted database and storage credentials cannot be decrypted.

### Encryption keys and rotation

Stored credentials (database passwords, storage configuration, notification secrets, TOTP secrets) are encrypted with AES-256-GCM. Each value records the ID of its key (`v2:<key-id>:…`, where the key ID is a 16-character fingerprint of the key, not the key). Values written by older releases have no key ID and decrypt with the original key (`APP_ENCRYPTION_KEY` or `data/.encryption-key`). Encrypted backup files carry the key ID in their header (`VBENC2`); older `VBENC1` files use the original key.

Several keys can decrypt at once:

- the original key (`APP_ENCRYPTION_KEY` or `data/.encryption-key`);
- keys generated by rotation, in `data/.encryption-keyring.json` (mode `0600`), one marked active;
- or, instead of the keyring file deciding, `APP_ENCRYPTION_KEYS` (first key active).

**Settings → Maintenance → Encryption keys** (administrators) lists key IDs, their state and how many stored values use each; key values are never shown or returned (`GET /api/settings/encryption`). The first administrator can rotate the key there (`POST /api/settings/encryption/rotate` with the current password and the phrase `ROTATE ENCRYPTION KEY`; signed-in browser sessions only, not API tokens). Rotation:

1. refuses to start if any stored value cannot be decrypted;
2. copies the current key files to `data/key-backups/<timestamp>/`;
3. writes a new keyring with a new active key and every old key kept as retired (written atomically);
4. re-encrypts every encrypted column in one SQLite transaction and records `encryption.key_rotate` in the audit log (key IDs and counts, never key values).

With `APP_ENCRYPTION_KEYS` set, VaultBack does not generate a key: put the new key first in the list, keep the old keys after it, restart, then use the same button to re-encrypt. The audit hash-chain key is fixed when the chain starts and is stored encrypted, so it is re-encrypted with the credentials and the chain keeps verifying after a rotation. No restart is needed after a file-based rotation.

Retired keys stay in the keyring until you remove them by hand. Encrypted backup files cannot be re-encrypted, so keep a retired key for as long as any retained backup file was written with it. After rotating, back up `data/.encryption-keyring.json` together with the database; the `data/key-backups/` folder holds key material and needs the same protection as the keys themselves. Rotation does not change the meaning of a full export package already made: it still contains the keys it was made with.

The public `/api/health` endpoint is intentionally limited to a liveness response. After sign-in, the GUI requests `/api/health/details` to check representative encrypted configuration records and dependency status. If `APP_ENCRYPTION_KEY` or `data/.encryption-key` is missing or wrong, the authenticated diagnostics response reports `encryption.status: "error"` and the GUI displays a recovery alert. Restore the original key and restart the application; do not delete or recreate the SQLite database. The sidebar pill follows the same check: **Protected workspace** only after the check passed, **Key problem** when it failed, and **Key not checked** before it ran or when the diagnostics request failed. The header chip shows **Live updates** only while the live-update stream is connected, **Reconnecting…** while the browser retries, and **Stale since** the time it dropped after 30 seconds or when the browser stops retrying.

The SQLite file is migrated automatically when new schema columns are introduced. Keep a recoverable copy before upgrades.

## Storage deployment notes

Live operational data uses the authenticated server-sent event stream at `/api/events`, not a repeating browser API poll. The stream is excluded from the normal API bucket after session authentication, is limited to three connections per session and five per user (a new stream closes the same user's oldest one; users behind a shared proxy never close each other's streams), sends heartbeats, and automatically closes when the session is revoked. Operators and viewers receive only process, backup-run, and storage-health topics; administrator-only sessions, per-IP rate-limit usage, and update topics are filtered at the server. Raw process output (the log lines of a running backup, which can contain hostnames, paths and client error text) is sent to administrators only; operators and viewers see the process status and stage, and `GET /api/processes` follows the same rule. If aaPanel/Nginx is used, disable proxy buffering for the VaultBack location so events are delivered immediately.

- **Local disk**: use the default `./data/backups` or a path allowed by the application. Local backup files are Git-ignored.
- **Live process monitor**: use the process indicator in the top bar on any registered page. Hover it for a compact summary, or click it to open the full live-process modal with stages, duration, and recent sanitized logs. The monitor receives server-sent updates over one authenticated stream and keeps completed or failed process summaries in memory for 15 minutes.
- **FTP/FTPS**: use a dedicated account and FTPS where supported.
- **WebDAV/Synology**: use the Synology WebDAV endpoint (commonly HTTPS port `5006`) and a dedicated account restricted to the backup directory. Prefer the NAS certificate hostname instead of an IP address. VaultBack verifies HTTPS certificates by default; only enable **Allow self-signed certificate** for that target when the NAS is on a trusted private network and its CA cannot be installed on the VaultBack host.
- **Google Drive/OneDrive**: use a narrowly scoped access token and protect `.env` and the SQLite encryption key.

The destination test button checks the configured storage adapter before relying on scheduled uploads.

## Web routes and 404 behavior

VaultBack serves the GUI and API from the same Node.js process. The registered browser routes are:

~~~text
/                 Overview
/overview         Overview (alias)
/databases        Databases
/connections      Databases (alias)
/storage          Storage targets
/schedules        Schedules
/jobs             Schedules (alias)
/history          Backup history
/runs             Backup history (alias)
/guide            Setup guide
/help             Setup guide (alias)
/settings         Settings
/sessions         Sessions & security (administrator only)
~~~

`/metrics` is the Prometheus endpoint (API token required; see Operations and API diagnostics), not a browser route.

Unknown browser paths, including the old standalone `/processes` path, return HTTP 404 and display the in-app Page not found screen. Use the top-bar process indicator to access live process information. Unknown `/api/*` endpoints also return HTTP 404 rather than the GUI shell.

## Troubleshooting

### Client command not found

Use **Settings → Database tools** to download or repair the bundled client pack. Sign in and check the authenticated diagnostics response at `/api/health/details` for the detected status. VaultBack does not use client binaries from `PATH` or operating-system installation folders.

### Windows `spawn EPERM`

The Node process is not allowed to launch child processes. Run VaultBack under a normal service account with permission to execute the bundled client binaries, then use **Repair and redownload tools** if the application-managed files are incomplete.

### `unknown variable 'sql_mode=...'`

Current VaultBack commands use `--no-defaults` and should not read incompatible option-file entries. Rebuild and restart the application after upgrading.

### `caching_sha2_password could not be loaded`

The bundled client must load its authentication plugins from the application directory. Current releases pass the portable `lib/plugin` directory explicitly to the client and dump commands. Use the versioned release archive or **Settings → Software updates** for production updates, and use **Settings → Database tools → Repair and redownload tools** if the portable package is incomplete. Do not copy a system client over the managed tools.

### Connection test fails

- Confirm the database server is running.
- Use `127.0.0.1` rather than `0.0.0.0` for a local server.
- Verify host, port, username, password, and SSL selection.
- Confirm the account can connect from the VaultBack host.
- Confirm the account can run `SHOW DATABASES` if using the schedule checklist.
- Check the application log for the non-secret client error.

### A schedule cannot be saved

Every schedule requires a name, database connection, storage target, cron expression, and—when using selected mode—at least one selected database.

Up to version 0.6.2 the schedule form also sent the database list's search box, and the API refused it with "property databaseSearch should not exist" whenever the database list had loaded. The form no longer sends it; reload the page after upgrading.

### A schedule, connection or storage target cannot be deleted

Deletes are refused (HTTP 409) while something still uses the item, and the dialog lists the counts. Change or remove the schedules, recovery plans, enabled PITR sources or queued work that use it first. When only run history references it, VaultBack archives it instead of deleting it, after you type its exact name: archived items are hidden and cannot be used again, but their runs stay listed and downloadable and no backup files are removed. Run history is never deleted with the item. See `docs/OPERATIONS_OVERVIEW.md`.

### Local backup permission errors

Ensure the VaultBack process user can write to `DATA_DIR` and the configured local backup directory. On Linux, check ownership of `/opt/vaultback/data`. On Windows, check the service account permissions.

### Port 3010 is already in use

Change `PORT` in `.env`, or stop the process currently listening on port 3010. If using a reverse proxy, keep VaultBack bound to localhost or a private interface.

## Audit log

Every change made through the API is recorded in the audit log: sign-in success and failure, logout, two-factor events, user, connection, storage, schedule, recovery and settings changes, restores, deletions, retries, cancellations, updates, imports and exports, and every backup download. Each row records the actor (user ID and the username at the time), the client IP address (see `TRUST_PROXY`), the outcome (`success` or `failure`), the action, the affected entity and metadata. Request bodies, passwords, tokens, TOTP secrets, recovery codes and encrypted values are never recorded. Routes that do not write a detailed row of their own get a generic row with the method, route pattern and path ID; a failed request gets a `failure` row with the HTTP status. Failed requests without a signed-in user are not recorded (except `403`), so anonymous clients cannot grow the log; failed logins are recorded by the login code itself.

**Tamper evidence.** Rows are linked in an HMAC-SHA256 hash chain: each row stores a `sequence`, the previous row's hash (`prev_hash`) and its own `hash`. The HMAC key is derived from the application encryption key with HKDF-SHA256 under its own label (`vaultback-audit-chain-v1`), so it is never the key that encrypts credentials. The latest sequence and hash are also kept, with their own HMAC, in the one-row `audit_chain_head` table, so removing rows from the end is detected. Rows written by versions before this one are the *pre-chain* segment: on the first start after the upgrade, the chain's first row (`audit.chain.started`) records how many pre-chain rows exist and an HMAC digest over them. Later changes, additions or removals in that segment are detected; what happened to those rows before the upgrade cannot be proven. The chain shows that rows were changed by someone without the key; anyone with both the SQLite file and the encryption key can rewrite the whole chain, so export the log regularly to storage that VaultBack cannot change.

**Verify and export** (administrators only):

- `GET /api/settings/audit/verify` walks the whole chain and returns `status` (`intact` or `broken`), row counts and the first broken link (`sequence`, row ID, action and a reason: `genesis_missing`, `pre_chain_modified`, `sequence_gap`, `prev_hash_mismatch`, `hash_mismatch` or `head_mismatch`). The Settings → Audit log panel shows this server result; the browser never computes it.
- `GET /api/settings/audit/export?format=csv|json&from=YYYY-MM-DD&to=YYYY-MM-DD` downloads the rows with their chain fields, oldest first. `from` and `to` are optional, accept a date or a full ISO timestamp and are inclusive (a date-only `to` covers that whole UTC day). The JSON export also contains the verification result and is the format to re-verify. In CSV, a cell that starts with `=`, `+`, `-`, `@`, tab or carriage return gets a leading `'` so spreadsheets do not run it as a formula. Each export is itself audited as `audit.export`.

Audit rows are never pruned automatically. Changing or losing the encryption key makes verification fail from the first row (`hash_mismatch`), because the chain key is derived from it.

## Security checklist

Before production use:

- Set a stable, high-entropy `APP_ENCRYPTION_KEY` outside source control.
- Keep the Content-Security-Policy that VaultBack sends (`script-src 'self'`, no inline scripts or event handlers). If a reverse proxy adds its own CSP header, make it at least as strict, and do not inject scripts into the page.
- Keep `.env`, `data/vaultback.sqlite`, and `data/.encryption-key` private.
- Run the process under a dedicated low-privilege account.
- Put HTTPS and an access-control boundary in front of the admin UI.
- Restrict database accounts to the privileges required for backup and discovery.
- Use dedicated, limited storage accounts or tokens.
- Keep local backup paths within the intended data directory unless arbitrary paths are explicitly required.
- Back up the VaultBack control-plane data separately.
- Periodically perform a real restore test in an isolated environment.
- Monitor failed runs and storage capacity.

VaultBack is a secure foundation, not a replacement for a production security review. Turn on two-factor authentication for every administrator (and consider `MFA_REQUIRED_FOR_ADMINS=true`). Add SSO/WebAuthn, external alerting, encrypted backup artifacts with a separate key, multi-instance job locking, and automated restore verification when required by the environment.

## Development commands

~~~powershell
npm ci
npm run start:dev   # watch mode
npm run typecheck   # typecheck without emitting dist
npm run build       # compile to dist/
npm start           # run the compiled application
npm run deploy:pm2  # install, build, and restart the existing PM2 process
npm test            # fast Jest unit suite (test/*.spec.ts)
npm run test:integration  # real-server backup, restore and PITR suite (needs VB_IT_* below)
npm run test:e2e    # Playwright browser smoke test (run npm run build first)
~~~

### Integration and browser tests

`npm run check:contrast` (`scripts/check-contrast.mjs`, no dependencies, also run by CI) reads the theme token blocks in `public/styles.css` and fails unless each theme has exactly one token block, every text token reaches 4.5:1 against the surface tokens it is drawn on, and the `--ui-focus` keyboard focus ring reaches 3:1 (WCAG 2.2 AA 1.4.3 and 1.4.11). Pass another stylesheet path as the first argument to check it instead.

`npm test` stays the fast unit suite; it ignores `test/integration/` and `test/e2e/`. CI (`.github/workflows/ci.yml`) runs both suites below on every push to `main`, every pull request and, through the release workflow, every release tag.

**Integration suite** (`test/integration/backup-restore.int.spec.ts`, `jest.integration.config.cjs`). Against a real server it saves a connection, a local storage target and a schedule through the services, runs the backup through the execution queue and the portable dump client, checks the artifact SHA-256 and verification, passes the restore preflight, restores as a new database and compares row counts and content checksums, refuses a new-name restore onto an existing database and an overwrite of the source server, overwrites a changed database after a verified safety dump, and inspects binary logging and captures raw binlogs (checksum and binlog header). It does not replay binlogs (PITR rehearsal). It creates and drops databases named `vbit_*` and needs global privileges (CREATE, DROP, SELECT, INSERT, RELOAD, REPLICATION CLIENT, REPLICATION SLAVE); never point it at production. Without the variables it reports one skipped test.

| Variable | Purpose |
| --- | --- |
| `VB_IT_MYSQL_HOST`, `VB_IT_MYSQL_PORT`, `VB_IT_MYSQL_USER`, `VB_IT_MYSQL_PASSWORD` | MySQL 8 server under test |
| `VB_IT_MARIADB_HOST`, `VB_IT_MARIADB_PORT`, `VB_IT_MARIADB_USER`, `VB_IT_MARIADB_PASSWORD` | MariaDB server under test |
| `VB_IT_MYSQL_ALIAS_PORT`, `VB_IT_MARIADB_ALIAS_PORT` | Optional second port that reaches the same server. The overwrite test needs a destination VaultBack does not treat as the source server, and is skipped without it |

The suite resolves client tools from `tools/` exactly as the app does. On Linux x64, `bash scripts/setup-ci-tools.sh mysql` links the distribution's MySQL 8 client (`mysql`, `mysqldump`, `mysqlbinlog`) into `tools/mysql/linux-x64/bin`, and `bash scripts/setup-ci-tools.sh mariadb` installs the official MariaDB client pack through the app's own tool installer (`npx tsx scripts/install-client-tools.ts`, SHA-256 checked). CI starts `mysql:8.0` (native password authentication, binary logging) and `mariadb:11` (binary logging) with `docker run`, because service containers cannot pass server options.

**Browser smoke test** (`test/e2e/smoke.e2e.ts`, `playwright.config.ts`). It needs `npm run build` and Chromium for Playwright (`npx playwright install chromium`; CI adds `--with-deps`). The global setup seeds a disposable `DATA_DIR` (a connection, a local storage target, a schedule and one completed run) and starts `dist/main.js` on `127.0.0.1:3411` (`VB_E2E_PORT`). The test creates the first administrator, signs out and in, fills the schedule form, opens and closes dialogs by keyboard (the sign-out confirmation, an unchanged database form, the schedule form with its "Discard unsaved changes?" confirmation, and the restore dialog from Backup history, including focus return after the history table re-renders), checking initial focus, the Tab trap, Escape and focus return, and loads every main route in light and dark themes at 390, 768 and 1440 px, checking for horizontal overflow. In both themes it also checks that keyboard focus on a select, a button, a navigation link and the theme toggle draws the solid 2px `--ui-focus` outline, and that no visible control on Overview, Backup history, Recovery Assurance or Settings is smaller than 24 x 24 px (inline text links and the backup activity cells are exempt). It fails on any console error, page error or Content Security Policy violation, except the failed requests a step declares (the signed-out session probe, and the database list when no database is configured). With `VB_E2E_DB_ENGINE`, `VB_E2E_DB_HOST`, `VB_E2E_DB_PORT`, `VB_E2E_DB_USER` and `VB_E2E_DB_PASSWORD` the seeded connection points at a real server and the test saves a schedule; without them it checks that the form reports the unreachable server and that the API refuses a schedule without a database.

`npm run deploy:pm2` is retained for source-code development deployments. For production aaPanel installations, use the versioned release archive, the hosted bootstrap installer, or **Settings → Software updates**; do not use `git pull` as the normal upgrade path.
