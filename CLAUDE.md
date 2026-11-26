# VaultBack — Claude Code project guide

VaultBack is a self-hosted MySQL/MariaDB backup manager: scheduled, encrypted, verifiable backups with a browser GUI, JSON API, storage adapters, restore workflows and Recovery Assurance (restore rehearsals, PITR readiness, policy findings). The product goal is backups an operator can **trust and prove**: report only what evidence supports (verified artifacts, tested restores), never a stronger guarantee.

This file is loaded every session, so it holds only what you need on every task. Details live in the files below; read the relevant section, not the whole file.

| Need | Read |
| --- | --- |
| Repository map, schedule data model, conventions, security rules, release flow | `AGENTS.md` (grep headings, read the matching section) |
| Domain terms (Schedule, Execution, Pair, Attempt, Source group, Queue, Verified freshness, Recovery confidence, Catch-up, Incident, Notification outbox) | `GLOSSARY.md`; use these words exactly in code, UI copy and docs |
| In-flight designs and their status | `docs/superpowers/specs/`, `docs/superpowers/plans/` |
| Install, configuration, env vars, troubleshooting | `README.md` (grep headings) |
| Recovery limits, threat model, operations, cache, releases | `docs/RECOVERY_ASSURANCE.md`, `docs/THREAT_MODEL.md`, `docs/OPERATIONS_OVERVIEW.md`, `docs/CLOUDFLARE_CACHE.md`, `docs/RELEASES.md` |

## Stack at a glance

- Node `>=22`, TypeScript (strict, CommonJS, decorators), NestJS 11 on Fastify. Source in `src/`, compiled to `dist/` (generated; never edit).
- Backend feature areas: `src/auth`, `src/database` (SQLite schema and migrations), `src/storage`, `src/backup` (scheduling, execution queue, protection, dumps and restores), `src/recovery`, `src/system` (SSE realtime, health, settings, cache, notification outbox), `src/common`.
- Largest module: `src/backup/backup.service.ts` (~1.5k lines). Prefer adding behavior to the focused `execution.*`, `protection.service.ts` and `notification-outbox.service.ts` modules over growing it.
- Frontend: plain JavaScript, no build step: `public/app.js` (routing, rendering, state), `operations.js`, `settings.js`, `live.js`, the canonical `styles.css`, and `index.html`.
- Control-plane state: SQLite via `sql.js` under `DATA_DIR`; credentials encrypted with `APP_ENCRYPTION_KEY` or `data/.encryption-key`. Dumps and restores use the portable clients under `tools/` (MySQL falls back to the MariaDB pack), never the OS `PATH`; only MySQL binlog replay may use an explicit `MYSQL_BINLOG_PATH`.
- Live updates use authenticated, role-filtered Server-Sent Events, not WebSockets.

## Commands

| Purpose | Command |
| --- | --- |
| Install dependencies | `npm ci` |
| Dev server (tsc watch + node watch) | `npm run start:dev` (default `http://127.0.0.1:3010`) |
| One focused test suite | `node node_modules/jest/bin/jest.js --runInBand test/<name>.spec.ts` |
| All tests (Jest, `test/*.spec.ts`) | `npm test` |
| Type check / build | `npm run typecheck` / `npm run build` |
| Frontend syntax | `node --check public/app.js` (and `operations.js`, `settings.js`, `live.js`) |
| Whitespace | `git diff --check` |
| Refresh GitNexus index | `node .gitnexus/run.cjs analyze --index-only` |

There is no lint script. `npm run reset-data` and `npm run reset-admin` are destructive: never run them without explicit confirmation.

**Run the app against disposable data.** `.env` points `DATA_DIR` at the real `./data`. For manual and browser testing, override it in the shell; `@nestjs/config` never overwrites variables that are already set, so this works for `DATA_DIR`, `PORT`, `HOST` and most settings. The disposable `DATA_DIR` also isolates the generated encryption key.

```powershell
$env:DATA_DIR = "$env:TEMP\vaultback-dev-data"; $env:PORT = "3011"; npm run start:dev
```

Exception: `NODE_ENV` and `APP_DOMAIN` are read through `configuredEnvValue()` in `src/common/app-config.ts`, where the `.env` value deliberately wins over the shell. Change those in `.env`, not the shell.

## Professional development workflow

Scale each step to the risk of the change. A one-line copy fix needs steps 1, 5 and 6; a change to scheduling, credentials, restores or migrations needs all of them.

1. **Orient.** Run `git status` and preserve unrelated work (this repo often has uncommitted agent and tooling files). Read the `AGENTS.md` section and any spec or plan that covers the area. Check whether the task touches a high-risk area: authentication and sessions, encryption and credentials, restore or delete paths, SQLite migrations, the execution queue or concurrency, SSE topic filtering, or release and update scripts.
2. **Clarify the requirement.** Restate the expected behavior and acceptance criteria. If design decisions are still open, use `/grill-me`, which works through them one round of questions at a time. Resolve domain terms against `GLOSSARY.md`; the `domain-modeling` skill updates `GLOSSARY.md` and records ADRs in `docs/adr/` (not created yet; the first ADR creates it) when a term or a hard-to-reverse decision settles.
3. **Plan multi-step work.** For changes spanning several modules, use the `writing-plans` skill and save the plan to `docs/superpowers/plans/YYYY-MM-DD-<topic>.md` with checkboxes, focused test commands and expected results. Keep the checkboxes current as you finish each step.
4. **Understand the code.** Graph first: GitNexus `query` for flows, `context` for a symbol. Then Serena `find_symbol` and `get_symbols_overview` to read only the needed bodies. Use text search for what the graph misses: Nest DI wiring, route decorators, SQL strings, `data-view` routes and frontend event handlers.
5. **Analyze impact before editing.** Run GitNexus `impact` (upstream) on every existing function, class or method you will change, and report its callers, affected processes and risk. Stop and warn on HIGH or CRITICAL; treat UNKNOWN as unresolved and confirm with text search. For shared types or API shapes, also check Serena `find_referencing_symbols`.
6. **Write a failing test first** when behavior changes or a bug is fixed. Add or extend a Jest spec in `test/` (existing specs cover execution, queue, cancellation, notifications, PITR, protection policy, realtime, DTOs, the health controller and UI workflow helpers). Run that one suite and confirm it fails for the expected reason.
7. **Implement the smallest coherent change.** Follow existing patterns: two-space indentation, semicolons, single quotes; validate input at controller and service boundaries; keep feature boundaries; keep schema changes additive and migration-safe for existing `DATA_DIR` data. In the frontend, use `esc()` for user-controlled HTML, the `data-view` routing model, and one canonical implementation per feature (no duplicate overrides appended to `app.js`). Add no runtime dependency without a clear need.
8. **Verify, focused then broad.** Run the focused suite, then `npm test`, `npm run typecheck`, `npm run build`, the `node --check` commands and `git diff --check`. Report only checks that actually ran and passed.
9. **Check the UI in a browser** whenever `public/` changes. Start the app on disposable data, open it in the built-in browser and check the changed routes in light and dark themes at phone, tablet and desktop widths. Look for horizontal overflow, focus states, modals, toasts, live SSE updates and console errors. A passing build is not visual proof; say what you did not check.
10. **Review.** Read your full diff for stray edits, debug output and secrets. Run GitNexus `detect_changes` (`scope: all`), and re-run it if the result is partial or truncated. For high-risk areas, get an independent `senior-reviewer` pass, and use the `security-audit` skill or `/security-review` for security-relevant changes.
11. **Document.** Update `README.md`, the matching `docs/` page and `AGENTS.md` when you add environment variables, migrations, restart requirements, routes or operator-visible behavior. Keep recovery and immutability claims within what the code proves (see the Security section of `AGENTS.md`).
12. **Commit, release and deploy only when asked.** Commits use conventional prefixes (`feat:`, `fix:`, `refactor:`, `docs:`, `chore:`) and come after `detect_changes`. Never commit `.env`, `data/`, dumps, keys or backup artifacts. Releases are `v*.*.*` tags; CI in `.github/workflows/release.yml` fails unless the tag matches the `package.json` version, and `package-lock.json` must be bumped to the same version by hand because CI does not check it. Follow the Release and Deployment section of `AGENTS.md`.

## Tools available in this project

- **GitNexus** (MCP server `gitnexus`, plus a CLI fallback through `node .gitnexus/run.cjs <command> --repo .`; for multi-word `query` text call `gitnexus query "..." --repo .` directly, because `run.cjs` splits quoted arguments): architecture graph, flows, `impact`, `detect_changes`, `rename`. The index lives in `.gitnexus/` and is registered as **VaultBack**. Check freshness against `git log -1` before relying on results for consequential changes, and refresh with `analyze --index-only`, which leaves this file and `AGENTS.md` untouched; `.gitnexusrc` also disables context-file and skill injection.
- **Serena** (MCP server `serena`, started with `--project-from-cwd`): TypeScript language-server symbol lookup, references and symbol-aware edits. Project config is `.serena/project.yml`; memories are in `.serena/memories/` (`project_overview` points back to these files). Its symbol cache is local and gitignored. In `public/app.js`, many anonymous listener callbacks share a name path, so select those by file and line or by their enclosing named function.
- **Built-in browser pane**: visual and console checks for the GUI, against the disposable-data server.
- **Native tools** (Read, Edit, Grep, Glob, shell): known small edits, config, docs, git and running checks.

Both MCP servers are registered in Claude Code's local config for this folder only; a new session must be started after registration for their tools to appear. If either is disconnected or stale, fall back to the CLI or to targeted native search rather than blocking.

## Skills and agents

| When | Use |
| --- | --- |
| Stress-test a plan or design before building | `/grill-me` (you invoke it; it hands off to the project `grilling` skill) |
| Find refactors that deepen shallow modules, with an HTML report | `/improve-codebase-architecture` (you invoke it; uses `codebase-design`, `grilling`, `domain-modeling`) |
| Deep-module vocabulary, seams, testability, design-it-twice | `codebase-design` (project skill) |
| Glossary terms and ADRs in `docs/adr/` | `domain-modeling` (project skill) |
| Multi-step implementation plan | `writing-plans` |
| GitNexus exploring, impact, debugging, refactoring, CLI | `gitnexus-*` skills in `.claude/skills/` |
| Serena and GitNexus usage rules | `dev-code-navigation` |
| Substantial UI work, accessibility, responsive layout | `dev-ui-ux`, `frontend-design`, `web-design-guidelines`, `ui-ux-pro-max` |
| Security review or audit | `security-audit`, `/security-review` |
| Bug-focused review of a diff | `/code-review`; quality cleanups with `/simplify` |
| Structured debugging, test strategy, ADRs, docs, deploy checklist, tech debt | `engineering:debug`, `engineering:testing-strategy`, `engineering:architecture`, `engineering:documentation`, `engineering:deploy-checklist`, `engineering:tech-debt` |
| Docs and prose style | `writing-guidelines` |
| Multi-agent plans or high-risk work | `dev-orchestration` |
| Agents | `senior-reviewer` (independent review of high-risk changes), `test-runner` (independent verification), `code-explorer` (read-only discovery that would flood context), `ui-designer` (substantial UI work) |

Project skills live in `.claude/skills/`. `grilling`, `codebase-design` and `domain-modeling` were installed with `npx skills` and are tracked in `skills-lock.json`; the `gitnexus-*` skills were installed by GitNexus, are not in the lock file, and are not refreshed by `analyze --index-only`. Other skills come from the user's global setup and plugins; use them only when they fit the task.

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
