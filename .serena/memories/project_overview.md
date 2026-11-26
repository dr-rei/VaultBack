# VaultBack project overview

Self-hosted MySQL/MariaDB backup manager: NestJS/Fastify backend (`src/`) and vanilla JavaScript frontend (`public/`) served by one Node >=22 process; control-plane state in SQLite (sql.js) under `DATA_DIR`.

Canonical sources (read these instead of re-exploring):
- `AGENTS.md`: repository structure, multi-source schedule model, verification commands, conventions, security rules, release flow.
- `GLOSSARY.md`: domain terms (Schedule, Execution, Pair, Attempt, Source group, Queue, Verified freshness, Recovery confidence, Catch-up, Incident, Notification outbox).
- `docs/superpowers/specs/` and `docs/superpowers/plans/`: in-flight design specs and implementation plans.
- `docs/RECOVERY_ASSURANCE.md`, `docs/THREAT_MODEL.md`: recovery limits and security assumptions.

Navigation notes:
- `src/backup/backup.service.ts` is the largest module (~1.5k lines); execution queue/state lives in `src/backup/execution.*`, protection in `protection.service.ts`, notifications in `src/system/notification-outbox.service.ts`.
- `public/app.js` has many anonymous event-listener callbacks with identical Serena name paths; select symbols by named function, or by file plus line, rather than by callback name.
- Tests: `npm test` (Jest, `test/*.spec.ts`). Typecheck: `npm run typecheck`. `dist/` is generated; never edit it.
