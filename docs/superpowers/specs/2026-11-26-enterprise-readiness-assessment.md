# VaultBack enterprise readiness assessment

Scope: read-only review of `C:\Project\node\vaultback` at HEAD `59e6435`. Every finding below was checked by reading the code. Nothing was run: no app, no tests, no browser. Severities are the ones confirmed during verification.

## 1. Executive summary

- **Overall: not enterprise-ready yet.** The foundations are good: SHA-256 checksums, restore rehearsals, server-side role checks, and a durable outbox for execution notifications. But four of the five pillars, and the testing bar, have gaps that block the target.
- **Proven recoverability: Partial.** A checksum is checked before a restore, and gzip and encrypted archives are fully decoded during verification. However, plain and ZIP dumps are marked "verified" after reading only their first 32 KB. Nothing checks the remote copy after upload. Deleting a schedule leaves its runs unreachable, because foreign keys are not enforced. Retention can delete the artifact it just uploaded and still record the run as success.
- **Safe destructive actions: Partial (weak).** Overwrite is the default mode and the only gate is a boolean the UI always sends as `true`. There is no preflight, no typed-name confirmation and no safety dump before overwrite. A "restore as new name" onto an existing database silently restores into it. Deleting storage targets, schedules or connections is not checked against existing references.
- **Roles, MFA and audit: Missing.** Roles are checked on the server, but there is no MFA and no API tokens. The audit log covers only about 9 actions (no logins, restores, deletes or downloads), has no hash chain and cannot be exported. There is one encryption key with no rotation. Two new privilege bugs: any admin can replace the whole control plane by importing a config package, and changing a user's password does not end their existing sessions.
- **Observability: Partial.** Health endpoints and an execution outbox exist. Missing: `/metrics`, and SMTP, Slack and Teams notifications. Restore and rehearsal failures never send a notification. Some alerts bypass the outbox and are lost when sending fails.
- **Accessible UI: Partial.** Light and dark themes and a focus trap exist. But several dialogs ignore Escape and do not manage focus, error toasts disappear after 3.5 s, focus rings on form fields are faint, and some status labels are misleading ("Workspace protected", "Live updates").
- **Testing bar: Missing.** CI runs no tests at all, so release tags publish without Jest. There are no MySQL 8 or MariaDB integration tests and no browser smoke test.

## 2. Scorecard

| Pillar | Status | Key evidence | Top gap |
|---|---|---|---|
| 1. Proven recoverability | Partial | SHA-256 checked before restore and download (`backup.service.ts:540`, `:483`); gzip and AES-GCM fully decoded (`:874-886`) | A 32 KB header sniff is labelled "verified" (`backup.service.ts:882-891`) |
| 2. Safe destructive actions | Partial (weak) | Overwrite needs `overwriteConfirmed` (`backup.service.ts:521`); restore is admin-only | Overwrite is the default; the flag is always `true` from the UI (`public/app.js:1336`); no preflight or typed-name confirmation |
| 3. Roles, MFA, audit, keys, tokens | Missing (roles only) | `requireAdmin` checks role on the server (`auth.service.ts:87-89`) | No MFA, no tokens; narrow, untamper-evident audit log (`database.service.ts:118`); any admin can import a full config (`system.controller.ts:66`) |
| 4. Observability | Partial | Execution outbox with retry (`notification-outbox.service.ts:30`); `/api/health/*` | No `/metrics`; no SMTP, Slack or Teams; no restore-failure alerts |
| 5. Accessible UI | Partial | Global Tab trap (`app.js:2144-2154`); restore and process modals handle focus | Recovery and user dialogs: no Escape, no focus handling; toasts; faint focus ring |
| Testing bar | Missing | 28 Jest unit specs | No CI test workflow (`.github/workflows/release.yml` only), no real-database or browser tests |

## 3. Bugs and risks to fix now

None of the findings is rated critical. The items below are high severity, ordered by blast radius.

| # | Issue | Evidence | Impact | Fix | Effort |
|---|---|---|---|---|---|
| 1 | Any admin can replace the whole control plane by importing a full config package | `system.controller.ts:66` (only `requireAdmin`; compare the `isPrimaryUser` check at `:36-37`); `system.service.ts:205-213` checks only the header and the envelope; `database.service.ts:240-241` copies the files over the live DB on restart | A non-primary admin can make themselves the primary admin, wipe the audit trail and bring back revoked sessions. The import's own audit row is lost. | Allow only the primary admin; require re-entering the password and typing a confirmation; bind the package to the instance with a MAC; run `integrity_check` and a schema check; leave out the sessions table; write the audit row into the staged DB | M |
| 2 | Changing a user's password does not end their sessions | `auth.service.ts:117-133` (no session delete); the 12 h session lifetime at `:68`; `auth.controller.ts:66-71` (SSE stream not disconnected) | After an admin resets a compromised password, the attacker's cookie keeps working for up to 12 h | Delete the user's sessions and close their SSE streams when the password changes | S |
| 3 | Viewers can download full backup archives, and downloads are not audited | `backup.controller.ts:112`, `:117-137` (`requireSession` only); `backup.service.ts:465-471` | Read-only accounts can take full database dumps with no record. Confirm whether viewers are meant to download at all. | Require operator or admin (or a named permission); audit actor, run and filename | S |
| 4 | The encryption-key check samples an arbitrary `app_settings` row, which may be plaintext | `database.service.ts:219-229` (`LIMIT 1`, no filter for encrypted rows); plaintext rows are written at `execution.service.ts:22`, `notification-outbox.service.ts:61`, `asset-cache.service.ts:115` | False "key is missing or does not match" error, which blocks storage, backup and restore reads (`:216-218`) and can push an operator to change the key | Check only encrypted columns; add a regression test that inserts a plaintext row first | S |
| 5 | Foreign-key cascades are not enforced, so deletes orphan backup runs | No `PRAGMA foreign_keys` anywhere in `src`; `deleteJob` at `backup.service.ts:366`; `downloadRun` joins `backup_jobs` at `:467` | Deleting a schedule makes its archives impossible to download or restore. Retention and reconciliation skip them. | Refuse the delete while runs exist, or archive and detach them first. Do **not** just turn the pragma on: cascades would then delete run history. | M |
| 6 | Deleting a storage target checks no references and is not audited | `storage.service.ts:74`; `storage.controller.ts:19-22`, `:37-41` | One click strands every artifact on that target (download, verification and retention stop working). Credential changes are not audited either. | Refuse while references exist, or list them and require the typed name; audit delete and save | S |
| 7 | Restore defaults to overwrite, and the confirmation flag carries no information | `backup.service.ts:520-521`; `app.js:1336` (overwrite pre-selected; `overwriteConfirmed:true` hard-coded) | Overwrite is the default path; the server cannot tell a deliberate overwrite from a click-through | Default to `new`; reject a missing or unknown mode; require the typed target name on the server | S |
| 8 | "Restore as new name" silently restores into an existing database | `backup.service.ts:534` (existence check skipped when the flag is set), `:547-548` (`CREATE DATABASE IF NOT EXISTS`); `test/guided-recovery-ui.spec.ts:87` locks in this behavior | A restore into a "new" name that already exists merges into live data, contrary to the UI warning | In new mode, always refuse an existing name; make overwrite an explicit choice | S |
| 9 | A failed restore leaves a partial database with no cleanup and no record | `backup.service.ts:548-549`, `:576-580`; no row written on failure (`:572-573`) | An orphaned scratch database, or a half-applied overwrite with no trace | Track the databases each attempt touches; drop what it created or report it; write a failure record | M |
| 10 | "Verified" means a header sniff for plain and ZIP dumps | `backup.service.ts:882-891`, `:867`; `protection.service.ts:39`; no end-of-dump marker check anywhere | A truncated dump counts as verified and as fresh protection | Check the end-of-dump marker and the ZIP CRCs; until then rename the status (for example "header readable") | M |
| 11 | Restore, rehearsal and PITR failures never send a notification | The only notify call in the restore path is `backup.service.ts:575` (labelled `backup_success`, which is off by default at `system.service.ts:81`); `src/recovery` has no notify calls | A failed restore of production data goes unalerted | Add `restore_success`, `restore_failed`, `rehearsal_failed` and `pitr_gap` events, sent through the outbox | M |
| 12 | Releases are published with no test gate | `.github/workflows/release.yml` is the only workflow and never runs `npm test` | A tag can ship a backup tool whose test suite has never run | Add a CI workflow (typecheck, Jest, build, `node --check`, real MySQL 8 and MariaDB jobs) and make the release depend on it | M |

## 4. Prioritized backlog

### Release 0: security hotfix
No finding is rated critical. These are high severity, small, and worth shipping before any feature work.

**Status (2026-11-26, uncommitted):** all four items are implemented with tests, and the CI gate from Release C is added (`.github/workflows/ci.yml`; the release now depends on it). Deferred from the import item: binding packages to an instance with a MAC, and re-entering the password. New follow-ups from review: Fastify's default 1 MiB body limit rejects real full-import packages (`main.ts:56`); viewers still see Download controls (`app.js:1338`, `operations.js:143`); a role change does not close open SSE streams.

| Title | Why | Evidence | Acceptance criteria | Effort |
|---|---|---|---|---|
| Restrict full import to the primary admin and bind packages to the instance | Privilege escalation and audit wipe | `system.controller.ts:66`; `system.service.ts:205-213` | A non-primary admin gets 403. A package from another instance, with a bad MAC or a failed integrity check, is rejected. Sessions are not imported. The audit row survives the restart. | M |
| End sessions when a password changes | Compromised sessions stay valid | `auth.service.ts:117-133` | After a reset, the old cookie gets 401 and its SSE stream is closed. A test covers it. | S |
| Gate and audit downloads | Viewers can take dumps unrecorded | `backup.controller.ts:112-137` | Viewer gets 403 (or the policy is documented). Every download writes an audit row with actor, run and filename. | S |
| Fix the false encryption-key error | Blocks restore access and misleads operators | `database.service.ts:219-229` | Only encrypted columns are sampled. A test with a plaintext row inserted first passes. | S |

### Release A: proven recoverability and destructive safety

| Title | Why | Evidence | Acceptance criteria | Effort |
|---|---|---|---|---|
| Safe restore defaults | Overwrite is the default; the flag is meaningless | `backup.service.ts:520-534`; `app.js:1336` | Mode defaults to `new`. A missing or invalid mode is rejected. New mode refuses an existing name. Overwrite requires the typed target name, checked on the server. Tests are updated. | S |
| Restore preflight endpoint and UI | Pillar 2 requires it | `backup.service.ts:514-576` | Before confirming, the UI shows: target exists, size and object counts, free space, checksum status, object list. The restore button stays disabled until the preflight passes. | L |
| Safety dump before overwrite | An overwrite cannot be undone today | No snapshot step in `src/backup` | An existing target is dumped and verified before an overwrite. The overwrite does not start if the safety dump fails. The safety dump has a retention rule. | M |
| Refuse overwrite of the source database | A restore can overwrite the database it came from | `backup.service.ts:522-527` | Overwrite is rejected when the destination connection is the source connection. Do not restrict destinations to recovery connections. | S |
| Restore failure cleanup and record | Partial databases are left behind with no trace | `backup.service.ts:548-580` | A failed attempt drops the databases it created, or lists them. A failure record and an audit row are written. | M |
| Strengthen verification or rename it | Header sniff labelled "verified" | `backup.service.ts:882-891`, `:867` | Plain dumps need the end-of-dump marker. ZIP checks every entry's CRC. Otherwise the status reads "header readable" and does not count as fresh. | M |
| Check the remote copy after upload | A short or corrupt remote write is recorded as success | `backup.service.ts:715-720`; `storage.service.ts:386-394` | Remote size (and checksum or ETag where available) is compared before success. Checksums are sent on every upload that supports them. | M |
| Safe retention ranking | A clock regression deletes the new artifact; the run is then overwritten back to success | `storage.service.ts:210-212`, `:287`, `:388`; `backup.service.ts:712`, `:726-736` | Rank by recorded upload time or a database sequence. Never delete the artifact just recorded. Do not overwrite an `expired` status. | M |
| Track artifacts by run, not by prefix; warn when retention is skipped | Prefix changes and Object Lock silently stop retention; the log says "No older backups needed removal" | `backup.service.ts:726`, `:735`; `storage.service.ts:388` | Retention covers every run of the schedule. Skipped retention shows a warning and correct copy. | M |
| Reference checks before deleting a schedule, connection or storage target | Orphaned runs and stranded artifacts | `backup.service.ts:283`, `:366`; `storage.service.ts:74` | A delete with references is refused, or detaches and archives the references after a typed confirmation. A test deletes a schedule that has runs. | M |
| Count only "passed" rehearsals as tested | A rehearsal that left a scratch database still counts as proven | `recovery.service.ts:41`, `:156`, `:198` | A `warning` result does not clear the "untested" finding. A test covers both paths. | S |
| Label unverified downloads | Unhashed archives are delivered with no signal | `backup.service.ts:448-450`, `:470-485` | Status and a response header report verification. The UI shows "Unverified". | S |
| Record stage-specific warnings at shutdown | Orphaned remote artifacts; the original error is overwritten | `backup.service.ts:82-93`, `:748` | Running rows get stage warnings. The original error is kept next to the warnings. | M |
| Object Lock tests | The immutability claim has no test | `storage.service.ts:385-388`; no lock tests in `test/` | Tests assert the COMPLIANCE headers, no `DeleteObject` call on locked targets, and the label only after the configuration check passes. | M |

### Release B: access, MFA, audit, keys, tokens

| Title | Why | Evidence | Acceptance criteria | Effort |
|---|---|---|---|---|
| Admin TOTP MFA with recovery codes | Pillar 3 | No MFA routes or columns (`auth.controller.ts:16-98`; `database.service.ts:107`) | Admins cannot sign in without TOTP after enrolment. Recovery codes work. Enrolment and use are audited. | L |
| Full audit coverage | Logins, restores, deletes, downloads and storage changes are unaudited | 9 call sites; 0 in `src/auth`, storage and recovery | One helper or interceptor covers every mutating route, login success and failure, logout and downloads. It records actor, IP and outcome, without secrets. | M |
| HMAC hash-chained audit log with CSV and JSON export | Tamper evidence and export | `database.service.ts:118`; `system.service.ts:353-355` | Chain columns use a separately derived key. A verify endpoint exists. The UI shows integrity status only after the server chain exists. Export works. Audit rows are never pruned automatically. | M |
| Scoped, revocable API tokens | Automation needs full cookie sessions today | `auth.service.ts:73-78` | Tokens are stored hashed, with scope, expiry and last-used time. Each can be revoked. Use is audited. | L |
| Versioned keys and rotation | One key, no key ID in ciphertext | `database.service.ts:205-242` | Ciphertext carries a key ID. Several keys can decrypt. A rotation job re-encrypts everything and is audited. | L |
| Login rate limit always on, trusted proxy configured, per-account lockout | Production-only; one shared bucket behind a proxy; unauthenticated SSE uses up the login allowance | `main.ts:56`, `:98-112` | The auth bucket applies in every environment. An explicit trusted-proxy setting exists. SSE has its own bucket. Lockout is per account. | S |
| Hash session IDs at rest; leave sessions out of exports | Raw bearer values in the DB and in exports | `auth.service.ts:66-76`; `system.service.ts:196-199` | The DB stores a SHA-256 of the token. Exports contain no sessions. | S |
| Harden the full export | scrypt N=2^14, 12-character minimum, raw key inside; the UI copy understates it | `system.service.ts:217-218`; `index.html:125` | Version 3 package with scrypt N ≥ 2^17 or Argon2id, a 16-character minimum, and a plain warning in the UI. | S |
| Fix partial user PATCH | An omitted role turns a viewer into an operator; an omitted username fails | `auth.controller.ts:71` | `??` merge with current values; partial-update tests. | S |
| Content-Security-Policy | No CSP; 45 inline handlers | `main.ts:61` | Strict CSP with `script-src 'self'`. Inline handlers moved to event listeners (also fixes `app.js:1540`, `:1566`). | M |
| Signed update manifest and in-progress lock | Unsigned manifest; checksum comes from the same source; two updates can run at once | `system.service.ts:277-343` | Detached signature checked against a pinned key; artifact host pinned; lock file; minimal environment passed to the update script. | M |
| Minor access hardening | Timing reveals usernames; per-IP SSE eviction; viewers see raw process logs; public `/ready` shows details | `auth.service.ts:43-44`; `realtime.service.ts:34-54`, `:42`; `health.controller.ts:43-58` | Dummy bcrypt comparison for unknown users. SSE limits per user or session. Log text for admins only. `/ready` returns status only. | S |
| AuthService spec | No direct tests for login, sessions or roles | No AuthService import in `test/` | Tests cover login success and failure, session limit eviction, forced logout, password change ending sessions, and role denial. | M |

### Release C: observability, notifications, tests

| Title | Why | Evidence | Acceptance criteria | Effort |
|---|---|---|---|---|
| CI test workflow and release gate | No tests run in CI | `.github/workflows/release.yml` | Typecheck, Jest, build and `node --check` run on PRs and tags. Release depends on them. | S |
| MySQL 8 and MariaDB integration jobs | MySQL 8 never actually run; red-run evidence missing | `docs/superpowers/plans/2026-10-31-backup-execution.md:60`, `:175` | Service containers run dump, restore, verify and PITR end to end on both engines. | M |
| Browser smoke test | Required by the testing bar | No Playwright or Puppeteer in `package.json` | Login, schedule create, restore-dialog keyboard path, light and dark themes at 390, 768 and 1440 px; fails on console errors. | M |
| Token-protected `/metrics` | Pillar 4 | No metrics code | Prometheus format: queue depth, pair status counts, stale and missed counts, outbox pending and exhausted, age of last verification. | M |
| SMTP, Slack and Teams adapters | Pillar 4 | `system.service.ts:86`, `:102-113`; `request-dtos.ts:198-199` | Each adapter has its own payload format, timeout and redacted errors, plus tests. Unknown providers are rejected, not silently changed to Discord. | L |
| Send every alert through the outbox | `notify` and `notifyOnce` swallow errors; the cooldown starts before sending | `system.service.ts:115-118`, `:229-235` | All callers use `record()`. The cooldown starts only after a successful send. | M |
| Restore and rehearsal notification events | Failures go unalerted; restore is labelled as a backup | `backup.service.ts:575` | New event types and preferences. A failure path emits an event. | S |
| Separate bad events from infrastructure errors in the outbox | A thrown error permanently drops a terminal alert | `notification-outbox.service.ts:40-61` | Only validation errors are dead-lettered. Others get bounded retries. A test covers it. | M |
| Retention for outbox rows and execution events | Unbounded growth; the whole DB is written out on each write | `database.service.ts:137-138`; `persist()` at `:42` | Documented retention setting. Audit rows are excluded from pruning. | M |
| Share SSE snapshots across connections | Protection is reassessed per connection every 2 s | `realtime.service.ts:140-166`; `protection.service.ts:37` | One computation per tick per topic. Index on `(job, conn, target, finished_at)`. Measured before and after. | M |
| Cap repeated enqueue failures | One failed-schedule event per minute, forever, never notified | `execution.service.ts:115-116` | After N failures the schedule enters an error state, one event is written and a notification is sent. | M |
| Webhook SSRF guard | Any HTTPS host, redirects followed, bearer token sent | `system.service.ts:87`, `:107-111` | Private and link-local addresses blocked at save and send time. No redirects. Token sent only to the generic provider. | M |
| Redact storage error text in alerts | Raw provider errors leave the host | `backup.service.ts:372` | Fixed message plus a code. URLs and tokens redacted. | S |
| Notification adapter and cooldown tests | The real adapters are mocked in tests | `test/execution-notifications.spec.ts:15`, `:66` | Each provider's URL, headers and body are asserted. A failed send does not start the cooldown. | S |
| Remove or implement `backup_retry` | A hidden, dead setting | `system.service.ts:81`, `:92`; `app.js:1683` | Removed, or emitted and tested. | S |
| Freshness grace only for schedules without history | Contradicts the spec | `protection.service.ts:42-59`; spec `:36` | Grace applies only without history. `graceUntil` is always shown with grace. Test added. | S |
| Work-claim liveness check (PITR) | Reused PIDs and a read-then-delete race | `backup.service.ts:96-132` | Claim stores start time or boot ID, or uses an OS lock. Stale-takeover test. | M |

### Release D: UI and accessibility

| Title | Why | Evidence | Acceptance criteria | Effort |
|---|---|---|---|---|
| One shared dialog manager | Four separate trap and Escape implementations | `app.js:1288-1307`, `:1469-1480`, `:2144-2154`; `operations.js:34-46` | One helper handles the dialog stack, initial focus, Escape, focus trap and focus return. All dialogs use it. | M |
| Escape and focus for the recovery, PITR and user dialogs | Keyboard users cannot dismiss them; focus is lost | `app.js:716`, `:822`, `:1548-1596`, `:1879-1903`; `index.html:141` has no `role="dialog"` | Escape closes each dialog. Focus moves into it and returns to the opener. `role="dialog"` and `aria-modal` are set. | S |
| Don't discard unsaved forms | A backdrop click or Escape wipes credential and schedule input | `app.js:715-720`, `:822` | Ask for confirmation when the form has changes. Never silently clear it. | S |
| Accessible error toasts | Errors vanish after 3.5 s; timers overlap | `app.js:46`; `index.html:72` | Errors use `role=alert` and stay until dismissed. The previous timer is cleared. | S |
| Honest status indicators | "Workspace protected" is static; "Live updates" stays on when the stream drops | `index.html:61-64`; `app.js:288`, `:298-300`, `:354-357`, `:1436-1438` | The pill reflects the key check, including a "not checked" state. Header and modal show "Reconnecting…" or "Stale since". | S |
| Visible focus ring | About 1.1:1 ring with the outline removed | `styles.css:286-293`, `:2439-2449` | Solid 2px outline at 3:1 or more in both themes (WCAG 2.4.7 and 1.4.11). | S |
| Token and contrast cleanup | Duplicate dark-theme block; legacy `--muted` at 3.87:1 | `styles.css:7`, `:672`, `:6470` | One token block per theme. Every text token at 4.5:1 or more, checked by a script. | M |
| Toggle semantics | Label and state disagree | `index.html:34`, `:71`; `app.js:27-38`, `:1189-1204` | A fixed label with `aria-pressed` or `aria-expanded` as the state. | S |
| Explicit label/for pairs | Labels are linked only by a runtime observer | `index.html:123`, `:141`; `app.js:2131-2141` | Static `for`/`id` pairs. Observer removed. | S |
| Guard the restore-test plan dialog | The plan can be opened with no schedules | `app.js:1560-1564` | "Create a backup schedule first" shown up front. | S |
| Restart flow | Reloads after a fixed 1.6 s | `app.js:1974-1985` | Reuse `waitForUpdatedServer` (`app.js:136-151`) and show restarting, success or timeout. | S |
| Expandable audit metadata | Only 6 fields shown; "+N more" cannot be opened | `app.js:1705-1716` | All fields can be viewed. | S |
| Fix the safe-export copy | Says "after importing it manually", but the safe export has no import path; no test of what it excludes | `index.html:124`; `system.service.ts:189-193` | Copy corrected. A test asserts no secret columns are exported. | S |
| Consolidate duplicate CSS selectors | Maintenance only | `styles.css:286`, `:2439`, `:2643`, `:3144`, `:3266` | One rule per component; visual check in both themes. | M |

## 5. Plan verification

| Plan or spec | Status |
|---|---|
| `docs/superpowers/plans/2026-10-31-backup-execution.md` | **Partly evidenced.** The "expect FAIL" red-run steps (lines 60, 73, 86, 98, 110, 122, 134, 147) are unchecked. Line 60 says the initial red-run evidence was not kept. Line 175 says openly that no real MySQL server was available; the MariaDB `mysqld` alias was used. The plan is honest about this, but the MySQL 8 paths have never run against MySQL 8. |
| `docs/superpowers/specs/2026-10-31-backup-execution.md` | **One deviation.** Line 36 allows a grace period only for schedules with no history. `protection.service.ts:42-59` also grants grace to a schedule with history once it has runs or pairs under a new configuration. Low severity. |
| `docs/superpowers/plans/2026-10-31-live-settings-cache.md` | **Not verified.** The file is untracked and was not read. Whether it covers the cost of recomputing SSE snapshots is unknown. |

## 6. Rejected or downgraded claims

**Rejected:**
- Dump password inherited through the environment and handled inconsistently: refuted. `MYSQL_PWD` is always overwritten or deleted (`backup.service.ts:909`, `:1092`, `:1473`). The three copies of that code are only a nit.
- SSE leaks execution or protection data to viewers: refuted. The SSE payload matches what REST already returns, and the admin-only audit events are never in it.
- Sidebar backdrop is `aria-hidden` but focusable: refuted. `aria-hidden` changes together with the `hidden` class (`app.js:1244-1247`).
- Copy says "random database names" although the prefix is editable: refuted. That copy belongs to a different dialog. The only leftover is a nit: the prefix is cut to 40 characters on save but 30 at run time.

**Downgraded or corrected:**
- Restore defaults to overwrite: critical to high. A checkbox and a dialog are still required.
- Release has no CI gate: critical to high. `npm run build` does run the TypeScript compiler.
- "Verified" status: scope narrowed. gzip and AES-GCM are fully decoded. The defect applies only to plain and ZIP dumps.
- No remote check after upload: high to medium. Transport errors already raise exceptions.
- Login rate limit and proxy bucket: high to medium. The impact is denial of service, not easier brute force. The citation is `main.ts:56`, not `:62`.
- Live-updates indicator: high to medium. The overview already shows a stale state.
- Unsaved form discard: high to medium. Input is lost; backup data is not.
- Notification provider list: high to medium. A missing feature, not a safety defect.
- Retention by filename: severity stays medium, but the effect is worse than reported. The run is rewritten to `success` after its artifact was deleted (`backup.service.ts:736`).
- Work-claim PID liveness: low. It affects PITR capture only, not backups or restores.
- Shutdown handling of running backups: low. Workers drain first. The quoted warning string does not exist in the code.
- Public readiness endpoint, process logs for viewers, raw error text in alerts, repeated enqueue failures, user PATCH, recursive temp-directory delete, freshness grace: all low. Each is admin-gated, narrow, or already partly mitigated.
- Audit coverage: corrected from 13 call sites to 9. The backup controller audits only reconcile.
- Focus-appearance criterion: miscited as WCAG 2.4.11. The applicable criteria are 2.4.7 and 1.4.11.

## Decisions (settled with the user, 2026-11-26)

1. **Viewer downloads:** operator and admin only (viewers get 403); every download is audited with actor, run and filename.
2. **Restore remediation order:** quick fixes first (default to new-name mode, refuse existing names in new mode, server-checked typed name for overwrite), then the preflight and the safety dump as a second step.
3. **Retention-by-filename severity:** raised to high; fix early in Release A.
4. **Where to start:** the CI test workflow first, then the Release 0 hotfixes, then Release A.
