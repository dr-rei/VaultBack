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
- `src/system/realtime.service.ts`: authenticated Server-Sent Events (SSE), not WebSockets. Topics include processes, backup runs, sessions, rate limits, updates, storage health, downloads, and admin recovery evidence.
- `public/index.html`: shared application shell and route markup.
- `public/app.js`: routing, API calls, rendering, modals, sidebar, themes, SSE subscriptions, and UI state.
- `public/styles.css`: canonical light/dark responsive stylesheet. Do not reintroduce `redesign.css`.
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
git diff --check
```

`npm test` runs the Jest suites in `test/` (`jest --runInBand`); a single suite can be run with `node node_modules/jest/bin/jest.js --runInBand test/<name>.spec.ts`. There is no lint script. For frontend work, use the in-app browser and inspect routes from top to bottom in both themes. Check modals, grouped selectors, search, pagination, toasts, SSE updates, focus states, mobile navigation, sticky layout, no horizontal overflow, and browser console errors. Do not clear runtime data during normal testing.

## Coding Conventions

Use two-space indentation, semicolons, single quotes, PascalCase classes, camelCase functions, and descriptive NestJS filenames. Keep feature boundaries intact. Validate request data at controller/service boundaries. In the frontend, use the existing `data-view` routing model, `esc()` for user-controlled HTML, cookie-based theme/sidebar preferences, and one canonical implementation per feature. Do not append duplicate function overrides to `public/app.js`.

## Security and Configuration

- Never commit `.env`, credentials, tokens, encryption keys, `data/`, dumps, or backup artifacts.
- Preserve both `DATA_DIR` and `APP_ENCRYPTION_KEY` across redeployments.
- `NODE_ENV=production` enables rate limiting and generic 500 responses. `RATE_LIMIT_PER_MINUTE` defaults to `800`; `MAX_LOGIN_SESSIONS_PER_USER=0` means unlimited.
- `APP_DOMAIN` restricts exact allowed hostnames in production. `APP_PROTOCOL` accepts `http`, `https`, or `both`; HTTPS requires certificate and key paths.
- Live SSE connections are authenticated and topic-filtered by role. Do not expose admin-only topics or credentials in snapshots/logs.
- Recovery tests must use generated disposable database names, never overwrite a destination, verify the restored result, and attempt cleanup in `finally`. A cleanup warning must remain visible as evidence.
- PITR readiness is only a capability assessment until binlogs are copied, retained without gaps, and a point-in-time restore is tested. Do not label `log_bin=ON` as a complete recovery guarantee.
- Existing local/FTP/WebDAV/Google Drive/OneDrive adapters must not be described as immutable without provider-enforced WORM/Object Lock evidence.
- Bundled tools are managed under `tools/<engine>/<platform>-<arch>/bin/`; do not reintroduce OS `PATH` dependency or plaintext credential logging. S3-compatible Object Lock is the only provider-enforced immutability path currently supported; it must be verified by a successful storage health check before policy code treats it as protected.
- PITR status is intentionally separate from PITR capture: `inspectPitr()` only inspects source capability, while the admin capture endpoint uploads raw binlog artifacts and checksums. Do not describe capture as automatic binlog application or a complete point-in-time restore.
- The GUI restart action sends a graceful termination signal and needs PM2, aaPanel, Docker, or systemd to relaunch the process. Plain `npm start` will not self-restart.
- Treat `npm run reset-data` as destructive and require explicit confirmation before using it on real data.

## Release and Deployment

`.github/workflows/ci.yml` runs typecheck, Jest, build and the frontend `node --check` commands on pushes to `main` and on pull requests. The release workflow `.github/workflows/release.yml` runs on tags matching `v*.*.*`, runs that CI workflow first and stops if it fails, verifies the tag against `package.json`, builds Linux x64 and Windows x64 archives, creates `latest.json`, and publishes a GitHub release. Update both `package.json` and `package-lock.json`, run verification, commit with a conventional message, create the matching tag, and push the branch and tag only when authorized.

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
