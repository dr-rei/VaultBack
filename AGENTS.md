# Repository Guidelines

## Project Context

VaultBack is a self-hosted database backup manager published at `https://github.com/dr-rei/VaultBack`. The application is a NestJS/Fastify backend and a vanilla JavaScript frontend served by the same Node.js process. It stores application state in SQLite under `DATA_DIR`, encrypts database and storage credentials at rest, and uses portable MariaDB-compatible client tools stored inside the application directory.

Releases are tagged `v*.*.*` and match the `package.json` version; check `git tag` for the latest one rather than relying on this file. Do not create or publish a new release unless the user explicitly requests it.

## Repository Structure

- `src/main.ts`: application bootstrap, host/protocol checks, rate limiting, static files, and error handling.
- `src/auth/`, `src/database/`, `src/storage/`, `src/backup/`, `src/system/`, `src/recovery/`: backend feature boundaries.
- `src/common/`: shared filters, guards, validation, and cross-cutting behavior.
- `src/backup/backup.service.ts`: scheduling, dump/restore execution, rotation, downloads, retries, and live process state.
- `src/recovery/`: Recovery Assurance plans, isolated restore rehearsals, policy findings, PITR/binlog inspection, recovery runbooks, and the administrator-only fleet enrollment foundation.
- `src/database/database.service.ts`: SQLite schema creation and migration-safe upgrades.
- `src/system/realtime.service.ts`: authenticated Server-Sent Events (SSE), not WebSockets. Topics include processes, backup runs, sessions, rate limits, updates, storage health, downloads, and admin recovery evidence. `registerSnapshotProvider(topic, provider, scope)`: `'shared'` (computed once per tick for all streams), `'role'` (once per role) or `'connection'` (default; for session- or query-specific payloads). Topic filters still run per stream.
- `src/system/metrics.service.ts` / `metrics.controller.ts`: `GET /metrics`, Prometheus text format written by hand (`renderPrometheus`), API token or session required (`requireSession`). Keep labels bounded (IDs, fixed status sets; per-pair series capped by `METRICS_MAX_PAIR_SERIES`) and never put hosts, database names or error text in labels.
- `src/backup/work-claim.ts`: PITR work claims (PID + per-process-run ID + host boot time + 30 s heartbeat; atomic aside-and-restore takeover). Use it for any new cross-process claim instead of read-then-delete.
- `public/index.html`: shared application shell and route markup.
- `public/app.js`: routing, API calls, rendering, modals, sidebar, themes, SSE subscriptions, and UI state.
- `public/dialogs.js`: the one dialog manager (loaded before the other scripts). Every modal is rendered by its feature, then registered with `openDialog(element, { onDismiss, guardUnsaved, initialFocus, ... })`; its close function removes or hides it and calls `releaseDialog(element)`. The manager owns `role`/`aria-modal`/`aria-labelledby`, the dialog stack, initial focus, Escape, the Tab trap, backdrop clicks, the `modal-open` body class and focus return (to the opener, a re-rendered copy found by `id` or `data-action`/`data-arg`, then `#main-content`). Cancel and close buttons of forms use `data-action="dismissDialog"` so unsaved changes are confirmed. Do not add per-dialog keydown, trap or focus-restore code. The mobile navigation drawer keeps its own handling.
- `public/styles.css`: canonical light/dark responsive stylesheet. Do not reintroduce `redesign.css`. All color and layout tokens live in the one `:root` block and the one `html[data-theme="dark"]` block at the top; add or change tokens there, never in a new token block (`npm run check:contrast` fails on a second block, on a text token below 4.5:1 and on a `--ui-focus` ring below 3:1). Keyboard focus is one `:focus-visible` rule (2px `--ui-focus` outline); do not add per-component outline rules or `outline: none` on focus. Extend an existing component rule instead of appending a second rule with the same selector.
- `scripts/`: release, deployment, reset, and update utilities.
- `docs/`: deployment, release, aaPanel, and terms documentation.
- `tools/`: platform-specific portable database clients; executable contents are ignored.
- `data/`: runtime SQLite database, encryption key, temporary files, and local backups. Never commit it.
- `dist/`: generated TypeScript output. Never hand-edit it.

## Multi-Source Schedule Model

Schedules retain legacy `database_connection_id` and `storage_target_id` columns for compatibility, while new selections use:

- `backup_job_connections(job_id, connection_id, database_names, position)`
- `backup_job_storages(job_id, storage_target_id, position)`

The schedule UI submits `connectionIds`, `storageTargetIds`, `databaseSelections`, and `databaseScope`. Database choices are searched and grouped by connection. A multi-source run executes every selected connection/storage pair sequentially. Run-level connection, database scope, database names, and storage target are recorded in `backup_runs`; history, download, restore, and rotation must use those run-level values rather than assuming the legacy job target.

When changing this flow, preserve migration behavior for existing single-source schedules and avoid losing `DATA_DIR` data.

Schedules, connections and storage targets have an additive `archived_at` column. Deletes go through `src/backup/delete-references.ts`: blocking references refuse with 409, run history requires `mode: 'archive'` plus the exact name and archives instead of deleting, so `backup_runs` never lose their schedule, connection or storage target. Listings, schedule selection, the scheduler, protection and the policy center skip archived rows; downloads and run history do not. Never cascade-delete run history.

## Development and Verification

Run from the repository root:

```text
npm ci
npm run start:dev
npm run typecheck
npm run build
npm test
node --check public/app.js
node --check public/operations.js
node --check public/settings.js
node --check public/live.js
npm run check:contrast
git diff --check
```

`npm test` runs the Jest suites in `test/` (`jest --runInBand`), excluding `test/integration/` and `test/e2e/`. `npm run test:integration` runs the real-server backup, restore and PITR suite when `VB_IT_MYSQL_*` or `VB_IT_MARIADB_*` are set (client tools come from `tools/`; `scripts/setup-ci-tools.sh` prepares them on Linux CI). `npm run test:e2e` runs the Playwright browser smoke test against `dist/` on a disposable `DATA_DIR` (build first; run `npx playwright install chromium` once). README, "Integration and browser tests", lists the variables. A single suite can be run with `node node_modules/jest/bin/jest.js --runInBand test/<name>.spec.ts`. There is no lint script. For frontend work, use the in-app browser and inspect routes from top to bottom in both themes. Check modals, grouped selectors, search, pagination, toasts, SSE updates, focus states, mobile navigation, sticky layout, no horizontal overflow, and browser console errors. Do not clear runtime data during normal testing.

## Coding Conventions

Use two-space indentation, semicolons, single quotes, PascalCase classes, camelCase functions, and descriptive NestJS filenames. Keep feature boundaries intact. Validate request data at controller/service boundaries. In the frontend, use the existing `data-view` routing model, `esc()` for user-controlled HTML, cookie-based theme/sidebar preferences, and one canonical implementation per feature. Do not append duplicate function overrides to `public/app.js`. Give every label a static `for`/`id` pair (or wrap its control; name a checkbox group with `role="group"` and `aria-labelledby`); there is no runtime label observer. Report outcomes with `toast(message, error)`: errors go to a `role="alert"` region and stay until dismissed, successes to a `role="status"` region and hide. Toggle buttons keep a fixed name and carry state in `aria-pressed` or `aria-expanded`.

## Security and Configuration

- Never commit `.env`, credentials, tokens, encryption keys, `data/`, dumps, or backup artifacts.
- Preserve both `DATA_DIR` and `APP_ENCRYPTION_KEY` across redeployments.
- Encryption keys live in `src/database/keyring.ts`. `DatabaseService.encrypt` writes `v2:<kid>:iv.tag.body` with the active key; `decrypt` reads that and the legacy `iv.tag.body` (original key first, then every other key). Key sources: `APP_ENCRYPTION_KEY`/`data/.encryption-key` (original key), `data/.encryption-keyring.json` (rotation keys), `APP_ENCRYPTION_KEYS` (environment-managed, first active). Any new encrypted column must be added to `ENCRYPTED_COLUMNS` so the startup check, rotation and import checks cover it. Backup files are `VBENC2` + kid (`VBENC1` = original key); get file keys from `backupFileKey()`, not `deriveKey()`. Rotation (`rotateEncryptionKey`, route `POST /api/settings/encryption/rotate`, primary admin, browser session, audited `encryption.key_rotate`) backs up key files to `data/key-backups/`, writes the keyring atomically before the one-transaction re-encryption, and never deletes a key. The audit chain key is stored encrypted in `app_settings.audit_chain_key` so it survives rotation. Never log, return or audit key values.
- `NODE_ENV=production` enables the general API rate limit and generic 500 responses. The login/setup bucket (10 per 15 minutes) and the unauthenticated `/api/events` bucket apply in every environment; bucket choice lives in `src/common/rate-limit-policy.ts`. `TRUST_PROXY` (unset = trust no proxy; IPs/CIDRs, a hop count or `true`) decides the client IP. `RATE_LIMIT_PER_MINUTE` defaults to `800`; `MAX_LOGIN_SESSIONS_PER_USER=0` means unlimited.
- Sessions are stored as `hashSessionToken(cookie)` (SHA-256, `src/common/session-token.ts`); never compare or store the raw cookie value. Startup hashes raw IDs left by older versions. The full export uses `exportWithoutRows(['sessions'])`.
- Accounts lock after `AuthService.LOCKOUT_THRESHOLD` failed logins (columns `failed_login_count`, `last_failed_login_at`, `locked_until`); `POST /api/auth/users/:id/unlock` (admin, CSRF, audited) clears it. Keep one login error message for wrong password, unknown user and locked account, and keep the dummy bcrypt comparison for unknown users. `PATCH /api/auth/users/:id` merges omitted fields with current values. `IMPORT_BODY_LIMIT_MB` (default `256`) raises the body limit for `POST /api/settings/import/full` only.
- Two-factor authentication: RFC 6238 TOTP in `src/auth/totp.ts` (node:crypto only). Columns `users.mfa_secret_enc` (encrypted with `DatabaseService.encrypt`), `mfa_enabled_at`, `mfa_last_step` (replay guard; update it with the conditional `mfa_last_step < ?`), `mfa_pending_secret_enc`, `mfa_pending_created_at`; table `mfa_recovery_codes` (scrypt hashes, single use). `AuthService.login` returns a session or an `MfaChallenge`; pending logins live in memory. Wrong codes go through `recordFailedLogin` (reason `bad_mfa_code`). `MFA_REQUIRED_FOR_ADMINS` is enforced in `requireAdmin` and `requireOperator` (not `requireSession`, so enrolment, `/me` and logout keep working). Only the primary administrator can reset another user's MFA. Never return or audit the stored secret or recovery codes.
- API tokens: table `api_tokens` (`token_hash` = `hashSessionToken(token)`, `token_prefix`, `scope` read/operate/admin, required `expires_at`, `last_used_at`/`last_used_ip`, `revoked_at`/`revoked_by`/`revoked_reason`). `AuthService.getSession` uses an `Authorization: Bearer` header when present (the cookie is then ignored) and returns an `AuthSession` with `auth_type: 'api_token'`, the effective role (lower of scope and the owner's current role) and a random `csrf_token`; `requireSession` skips CSRF for tokens and refuses writes for `read` tokens. Pass `{ browserOnly: true }` to `requireSession`/`requireAdmin`/`requireOperator` for routes a token must never reach (account, session, MFA and token management, full export/import, `/api/events`); any new route that mints credentials or changes sign-in security must do the same. Never compare `csrf_token` without checking `auth_type`. Password changes revoke the user's tokens; user deletion deletes them; full export leaves the table empty and import clears it. Never return or audit the token value.
- `APP_DOMAIN` restricts exact allowed hostnames in production. `APP_PROTOCOL` accepts `http`, `https`, or `both`; HTTPS requires certificate and key paths.
- Full import requires the primary administrator, their re-entered current password and the typed phrase `REPLACE CONFIGURATION`, all checked on the server. Packages are deliberately not bound to the exporting instance (disaster recovery to a fresh host). Full export writes version 3 packages (scrypt N=2^17 with `maxmem`, 16-character minimum, AAD `vaultback-full-export-v3`, the whole keyring); import still accepts versions 1 and 2 with the 12-character rule, refuses a package whose keys cannot decrypt its own encrypted values, and stages `.encryption-key.pending` and `.encryption-keyring.json.pending`.
- Live SSE connections are authenticated and topic-filtered by role; changing a user's role or password closes their open streams. Limits are per session and per user, never per IP. Raw process log text goes to administrators only (`redactProcessLogs`, a topic filter in `RealtimeService`). The public `/api/health/ready` returns status only. Do not expose admin-only topics or credentials in snapshots/logs.
- Recovery tests must use generated disposable database names, never overwrite a destination, verify the restored result, and attempt cleanup in `finally`. A cleanup warning must remain visible as evidence.
- User-facing restore (`restoreRun`) has no default mode: `new` refuses an existing name, `overwrite` needs the server-checked typed name (`confirmDatabaseName`) and is refused on the run's source connection (same id or host and port). A failed attempt drops only databases it created, writes a `restore`/`failed` verification report and a `backup.restore` audit row. Do not reintroduce an `IF NOT EXISTS` create or a boolean overwrite flag.
- `restoreRun` runs `preflightRestore` (also served read-only at `POST /api/runs/:id/restore/preflight`, admin-only) before any change and refuses on a failed check. An overwrite of existing databases first takes a safety dump with the portable dump client into `DATA_DIR/safety-dumps/`, verifies its end-of-dump marker and gzip round trip, records it (`safety_dump` verification report, audit row, failure record) and prunes to `RESTORE_SAFETY_DUMP_KEEP` (default 3). If the safety dump fails, the overwrite must not start. The UI keeps **Restore backup** disabled until a preflight for the current destination and mode passes.
- Archive verification (`verifyArtifact`) records `passed` only with the end-of-dump marker in every SQL file and, for ZIP, a matching CRC-32 and size for every entry; a readable header without the marker is `header-readable`, which `ProtectionService` never counts as verified freshness and the UI labels **Unverified**. Do not relabel a header sniff as verified.
- `StorageService.upload` checks the stored copy (size everywhere; SHA-256, MD5 or provider-checked Content-MD5 where available) and throws `Remote copy check failed` on a mismatch, so the pair fails. New adapters must return `{ location, remoteCheck }` with an equivalent check.
- Download routes send `X-VaultBack-Verification` (`verified` only for a matched SHA-256 plus a `passed` archive check) and `X-VaultBack-Archive-Check`.
- Audit log: every write goes through `DatabaseService.appendAudit` (via `SystemService.audit` or `AuthService.audit`); never `INSERT INTO audit_logs` directly, or verification reports `pre_chain_modified`. Chain logic lives in `src/database/audit-chain.ts` (HMAC-SHA256, key from HKDF label `vaultback-audit-chain-v1`, head in the one-row `audit_chain_head` table, genesis row `audit.chain.started` anchoring pre-chain rows). Every new mutating route, and every download route, needs `@Audited('<action>', '<entityType>')` from `src/common/audited.decorator.ts` (`test/audit-log.spec.ts` fails otherwise); `AuditInterceptor` writes the generic row with actor, IP and outcome when the handler writes none, and the per-request context fills the IP of rows written by services. Never put request bodies or secrets in metadata. Admin routes: `GET /api/settings/audit/verify`, `GET /api/settings/audit/export?format=csv|json&from&to` (audited as `audit.export`). Audit rows are never pruned; keep them out of any future retention job. The full import chains its `config.full_import` row with the package's key when the package has chain columns.
- Content-Security-Policy (`src/common/content-security-policy.ts`, registered through helmet in `main.ts`): `script-src 'self'`, `script-src-attr 'none'`. Never add inline `<script>` blocks, `on*=` attributes or `javascript:` URLs in `public/`; render buttons with `data-action="name"` (`data-arg`, `data-arg2`) and add the handler to `UI_ACTIONS` in `public/app.js`; forms that must not submit use `data-no-submit`. `test/content-security-policy.spec.ts` enforces this.
- In-app updates (`SystemService.checkForUpdate`/`startUpdate`, helpers in `src/system/update-security.ts`): the manifest is verified with a detached Ed25519 signature and a pinned key (`UPDATE_PUBLIC_KEY`, `UPDATE_PUBLIC_KEY_FILE` or `scripts/release-keys/update-public-key.pem`); no key means updates are refused. Artifact hosts are pinned to the manifest host plus `UPDATE_ARTIFACT_HOSTS`. `startUpdate` re-verifies the saved manifest, takes `DATA_DIR/update.lock` and spawns `scripts/update.mjs` with `minimalUpdateEnvironment`; the script takes the lock over and deletes it on exit, and restarts PM2 without `--update-env`. The release workflow signs `latest.json` with the `UPDATE_SIGNING_KEY` secret (`scripts/sign-release-manifest.mjs`) and fails without it. Never commit a private key.
- Notifications: providers are built in `src/system/notification-adapters.ts` (`buildNotificationRequest` is pure; `deliverNotificationRequest` sends). Unknown providers throw; never fall back to Discord. HTTP delivery uses `https.request` with `guardedNotificationLookup` (`src/system/notification-url-guard.ts`) and never follows redirects; do not switch to `fetch`, which follows redirects and bypasses the connection-time address check. Failures must be `NotificationDeliveryError` (fixed message plus code); never put provider error text, URLs or tokens in alert text, outbox rows or logs (`alertErrorCode`, `redactAlertText` in `src/system/alert-redaction.ts`). Every alert is recorded in the Notification outbox through `recordNotification` (`src/system/notification-record.ts`; `SystemService.notify`, `SystemService.notifyOnce` and `NotificationOutboxService.record` all use it); never call `sendNotification` from feature code. `notifyOnce` returns whether it recorded a row; its cooldown group is the `cooldown:<event>:<hash>:` event-ID prefix and starts only when a row is delivered. Restore, rehearsal and PITR alerts (`restore_success` off by default, `restore_failed`, `rehearsal_failed`, `pitr_gap`) carry names, IDs and `alertErrorCode` only; use a stable event ID (for example `rehearsal:pitr:<id>:failed`) so a repeated call sends one alert. In `NotificationOutboxService.materialize`, throw `InvalidNotificationEvent` for data that can never become an alert (dead-lettered at once); any other error becomes a `retrying` row retried with the delivery backoff. `prune()` runs hourly (`NOTIFICATION_OUTBOX_RETENTION_DAYS`, `EXECUTION_EVENT_RETENTION_DAYS`); it never deletes audit rows, actor events, unread events or the event at the outbox cursor. Enqueue failures: `ExecutionService.recordEnqueueFailure` with `ENQUEUE_FAILURE_LIMIT` (3) and the additive `backup_jobs.enqueue_failure_count` and `enqueue_error_at` columns. One provider is active at a time.
- Protection freshness grace applies only to pairs with no history (no run and no execution pair for the current configuration) and always carries `evidence.graceUntil`; do not reintroduce grace for pairs that have runs.
- PITR readiness is only a capability assessment until binlogs are copied, retained without gaps, and a point-in-time restore is tested. Do not label `log_bin=ON` as a complete recovery guarantee.
- Existing local/FTP/WebDAV/Google Drive/OneDrive adapters must not be described as immutable without provider-enforced WORM/Object Lock evidence.
- Bundled tools are managed under `tools/<engine>/<platform>-<arch>/bin/`; do not reintroduce OS `PATH` dependency or plaintext credential logging. S3-compatible Object Lock is the only provider-enforced immutability path currently supported; it must be verified by a successful storage health check before policy code treats it as protected. Saving a changed target configuration deletes its `storage_health` row, so the label needs a fresh check. Retention (`src/backup/retention.ts`) works from recorded `backup_runs` ranked by `artifact_sequence`, never by filename prefix or clock, never deletes the run just recorded, and never calls the provider delete on an Object Lock target (`StorageService.retentionBlockedReason`).
- PITR status is intentionally separate from PITR capture: `inspectPitr()` only inspects source capability, while the admin capture endpoint uploads raw binlog artifacts and checksums. Do not describe capture as automatic binlog application or a complete point-in-time restore.
- The GUI restart action sends a graceful termination signal and needs PM2, aaPanel, Docker, or systemd to relaunch the process. Plain `npm start` will not self-restart.
- Treat `npm run reset-data` as destructive and require explicit confirmation before using it on real data.

## Release and Deployment

`.github/workflows/ci.yml` runs typecheck, Jest, build, the frontend `node --check` commands and `npm run check:contrast` on pushes to `main` and on pull requests. The release workflow `.github/workflows/release.yml` runs on tags matching `v*.*.*`, runs that CI workflow first and stops if it fails, verifies the tag against `package.json`, builds Linux x64 and Windows x64 archives, creates `latest.json`, and publishes a GitHub release. Update both `package.json` and `package-lock.json`, run verification, commit with a conventional message, create the matching tag, and push the branch and tag only when authorized.

For aaPanel, use `docs/AA_PANEL.md` and `scripts/install-aapanel.sh`. The aaPanel installer is install-only: it downloads and verifies the release, preserves `.env`/`data`/`tools`, installs dependencies as the `www` user, and builds the app; PM2 start/stop/restart remains controlled by aaPanel’s GUI.

Recovery Assurance design and operational limits are documented in `docs/RECOVERY_ASSURANCE.md`; security assumptions and attacker stories are in `docs/THREAT_MODEL.md`.

Use commit prefixes such as `feat:`, `fix:`, `refactor:`, and `docs:` followed by an imperative description. Keep changes narrowly scoped and document new environment variables, migrations, and restart requirements.

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **VaultBack** (3437 symbols, 12525 relationships, 283 execution flows).

> Index stale? Run `node .gitnexus/run.cjs analyze --index-only` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? Bootstrap with `npx`, `bunx`, or `pnpm dlx` — e.g. `bunx gitnexus@latest analyze` (npm 11 npx crash; #1939).

## Always Do

- **MUST run impact before editing.** Use `impact({target: "symbolName", direction: "upstream"})` or `node .gitnexus/run.cjs impact "symbolName" --direction upstream --repo .`; report callers, processes, and risk. Never substitute grep for graph analysis.
- **MUST analyze graph changes before committing.** Use `detect_changes({scope: "all"})` (MCP) or `node .gitnexus/run.cjs detect-changes --scope all --repo .` (CLI fallback). `partial: true` or `truncated: true` is not a clean check — a zero means unseen, not unaffected; re-run it. For regression review: `detect_changes({scope: "compare", base_ref: "main"})` or `node .gitnexus/run.cjs detect-changes --scope compare --base-ref "main" --repo .`.
- MUST warn on HIGH/CRITICAL `risk` pre-edit; never use `riskSharedAxes` to waive a HIGH/CRITICAL `risk` warning. Compare File/symbol: MCP File omits axes; Graph-RAG expands File.
- **MUST treat `risk: UNKNOWN` as unresolved, not as low.** An empty caller set is not evidence the symbol is unused — it can also mean the callers are not resolvable by the index (plain-object property access, dynamic dispatch, cross-language calls). `impact` pairs `UNKNOWN` with a `riskNote` saying so. Confirm with a text search before treating the symbol as safe to change or delete; do not proceed on the strength of a zero.
- **MUST use `query({search_query: "concept"})` for concepts/flows, `context({name: "symbolName"})` for a named symbol, or `impact` for blast radius, on read-only callers, dependencies, imports, or execution flow.** Graph first; text search only for empty/`UNKNOWN`/literals.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (source→sink flows; needs `analyze --pdg`).

## Never Do

- NEVER edit a function, class, or method before MCP/CLI impact analysis.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis, and never read `UNKNOWN` as an all-clear — it means the walk could not answer, which is the one verdict that requires confirming by other means.
- NEVER rename symbols with find-and-replace — use `rename` which understands the call graph.
- NEVER commit before MCP/CLI graph change analysis.

## Resources

| Resource | Use for |
| --- | --- |
| `gitnexus://repo/VaultBack/context` | Codebase overview, check index freshness |
| `gitnexus://repo/VaultBack/clusters` | All functional areas |
| `gitnexus://repo/VaultBack/processes` | All execution flows |
| `gitnexus://repo/VaultBack/process/{name}` | Step-by-step execution trace |

## CLI

| Task | Read this skill file |
| --- | --- |
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus-exploring/SKILL.md` |
| Blast radius / "What breaks if I change X?" | `.claude/skills/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?" | `.claude/skills/gitnexus-debugging/SKILL.md` |
| Rename / extract / split / refactor | `.claude/skills/gitnexus-refactoring/SKILL.md` |
| Tools, resources, schema reference | `.claude/skills/gitnexus-guide/SKILL.md` |
| Index, status, clean, wiki CLI commands | `.claude/skills/gitnexus-cli/SKILL.md` |

<!-- gitnexus:end -->
