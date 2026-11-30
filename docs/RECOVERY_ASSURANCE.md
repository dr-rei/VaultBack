# Recovery Assurance

Recovery Assurance turns “the backup job succeeded” into evidence that a database can actually be recovered.

## Evidence recorded at backup time

- **Archive verified** (`passed`): the artifact decrypted and decompressed, every SQL file contains the dump client's end-of-dump marker, and every ZIP entry matched its CRC-32 and size. Only these runs count toward verified freshness.
- **Header readable** (`header-readable`): the SQL header is readable but an end-of-dump marker is missing, so the dump may be incomplete. The run is labelled **Unverified** and does not count as protection.
- **Remote copy check**: after upload, the stored copy's size is compared with the local artifact, plus a checksum where the provider offers one (SHA-256 for local folders, provider-checked Content-MD5 for S3, MD5 for Google Drive, SHA-256 or SHA-1 for OneDrive when reported). FTP and WebDAV are checked by size only. A mismatch fails the pair.

None of these prove that a restore works; only a restore rehearsal does.

## Restore rehearsals

1. Open **Recovery assurance** and choose **Add restore test**.
2. Select a backup schedule and a separate database connection. The destination should be an isolated server or a disposable database account.
3. Choose a weekly or monthly cron schedule.
4. Use **Run test** for the first rehearsal.

VaultBack selects the latest successful artifact, confirms the file still exists, restores it under a generated temporary database name, verifies the destination, records RPO/RTO and evidence, and removes the temporary database. It never uses the overwrite restore mode for a recovery test. A failed cleanup is reported as a warning so an administrator can remove the temporary database manually.

Each new backup run records its source, storage, configuration, database list, and expected table/view names. Restore verification checks those objects after import. Historical runs that lack a checksum or complete recorded expectations fail closed; create a new backup before using those runs for a verified rehearsal.

The first implementation supports single-database “restore as new name” verification. Multi-database archives remain available for ordinary restore, but are not silently treated as a complete isolated rehearsal.

## Policy findings

The policy center flags missing successful backups, stale recovery points, schedules without a restore rehearsal, and storage targets without provider-enforced immutability evidence. Local disk, FTP, WebDAV, Google Drive, and OneDrive are not described as immutable merely because they are remote or encrypted. VaultBack supports S3-compatible Object Lock: create the bucket with Object Lock enabled, configure an S3 target with **Require provider-enforced Object Lock**, then run its health check. VaultBack uploads with COMPLIANCE retention and never sends a delete request to an Object Lock target; each run that would have rotated older backups carries a retention-skipped warning instead. A successful configuration test is required before the policy treats it as verified, and changing the target's configuration clears that result until the next health check.

Only a restore test that **passed** proves a recovery point. A test that ended with a warning (for example a scratch database that could not be dropped) keeps the "Latest recovery point has not been proven" finding and adds a cleanup finding; resolve the warning and run the test again.

## Scheduled point-in-time recovery

PITR is disabled until an administrator configures it. Choose a MySQL or MariaDB source, an enabled single-file schedule that covers all user databases and includes views, routines, triggers, and events, a storage target for binlogs, and a capture interval from 1 to 1,440 minutes. “All databases” here means all visible user databases; VaultBack excludes the `mysql`, `sys`, `performance_schema`, and `information_schema` system schemas so PITR does not restore server accounts or internal metadata.

After the next successful baseline run, VaultBack records the engine-specific binlog coordinate in the dump (`--source-data=2` for MySQL, `--master-data=2` for MariaDB). MySQL's option requires a suitable privilege for `SHOW BINARY LOG STATUS` and `RELOAD`; the dump account also needs the object-reading privileges for the selected databases. Confirm the exact privilege requirements for the installed MySQL or MariaDB version and grant only what the dump and remote binlog client need. MySQL's `mysqlbinlog --read-from-remote-server` requires `REPLICATION SLAVE` on the source. The managed MariaDB binlog client may not recognize newer MySQL server versions; set `MYSQL_BINLOG_PATH` to a compatible MySQL `mysqlbinlog` executable when needed. This setting affects only PITR binlog capture and replay; normal database connections continue to use the managed tools. See the [MySQL mysqldump documentation](https://dev.mysql.com/doc/refman/8.4/en/mysqldump.html), [MySQL mysqlbinlog backup documentation](https://dev.mysql.com/doc/refman/8.4/en/mysqlbinlog-backup.html), and [MariaDB mariadb-dump documentation](https://mariadb.com/docs/server/clients-and-utilities/backup-restore-and-import-clients/mariadb-dump).

VaultBack captures the source's visible binlog sequence on the configured interval, uploads each raw file with a SHA-256 checksum, and versions repeated captures of the active log. A changed log prefix, an unparseable sequence, a missing number, a purged baseline log, or a failed capture marks coverage as a gap. `log_bin=ON` alone is only a capability signal. Keep the interval comfortably shorter than the source's binlog expiration period. PITR artifacts are not automatically pruned, so storage grows until an administrator removes old evidence after checking which baseline runs still depend on it.

To rehearse a recovery point, configure a dedicated recovery-only MySQL or MariaDB connection of the same engine, select the current baseline run, and choose a UTC time within the captured range. VaultBack converts that UTC time to the client machine's local timezone for `--stop-datetime`, which both vendor tools interpret locally. The recovery account needs permission to create and drop scratch databases, create the backed-up objects, and apply binlog events. MySQL binlog replay may require `BINLOG_ADMIN` or `REPLICATION_APPLIER` plus the event-specific database privileges; MariaDB privilege names vary by version (including `BINLOG REPLAY` or administrative privilege requirements). Do not use a general production account for the recovery destination.

Rehearsal downloads and hash-checks the baseline and every required binlog, checks sequence continuity, decodes events only up to the requested time, and replays them into randomly named scratch databases. It checks that the names do not already exist, creates each database exclusively, verifies the restored objects, and attempts cleanup in `finally`. Cleanup failures remain in the rehearsal evidence. Server accounts, grants, global configuration, dynamic SQL (`PREPARE`/`EXECUTE`), stored procedure calls, external-file statements, and other server-level actions are outside the PITR claim and are rejected. Database references embedded in strings are not rewritten; if an unrecognized reference remains in executable SQL, validation stops before replay. VaultBack uses dump completion as the conservative earliest accepted recovery timestamp, so a target inside a long-running baseline dump is refused even if its actual binlog coordinate was recorded earlier.

A continuous capture status is evidence that the baseline coordinate and visible log sequence have been captured; it does not prove every event can be applied successfully. A successful point-in-time rehearsal is the evidence that that specific base, target time, and recovery connection worked. See [MySQL point-in-time recovery](https://dev.mysql.com/doc/refman/8.4/en/point-in-time-recovery.html), [MariaDB point-in-time recovery with logical dumps](https://mariadb.com/kb/en/point-in-time-recovery-pitr/), [MySQL binlog rewriting limits](https://dev.mysql.com/doc/refman/8.4/en/mysqlbinlog.html), and [MariaDB binlog rewriting limits](https://mariadb.com/docs/server/clients-and-utilities/logging-tools/mariadb-binlog/mariadb-binlog-options).

## Fleet foundation

The administrator-only fleet section stores an installation identity and a hash of a one-time enrollment token. The token is never returned or stored in plaintext. Revocation is recorded in the local control plane. This is an enrollment and accountability foundation, not remote command execution or credential sharing.

## Operational targets

Record a recovery point objective (how much data may be lost) and recovery time objective (how long restoration may take) for each important schedule. Rehearse the highest-value schedule first, keep at least one isolated destination, and preserve the evidence with the application database.

## Guided artifact rehearsal

The Restore action in backup history first offers an isolated rehearsal. Configure a dedicated recovery connection of the same engine on a different server/source group. A normal backup connection is not accepted, including through legacy destination aliases. Host/port normalization catches identical and loopback addresses; it does not resolve DNS aliases. Use explicit source groups and network/account restrictions to ensure aliases cannot reach the production server.

The administrator starts `POST /api/recovery/rehearsals` with `backupRunId` and `recoveryConnectionId`, then reads `/api/recovery/rehearsals/:runId`. The asynchronous result records the artifact checksum, destination, timestamps, generated database mapping, expected-object verification and cleanup warnings separately from recurring plans. Closing the browser dialog stops monitoring only; server cleanup continues. Shutdown waits for active rehearsal work before releasing application data ownership.

Rehearsal verifies the stored SHA-256 and archive manifest, rejects empty/unverifiable expectations, validates every SQL member and its rewritten database references before creating scratch databases, and refuses collisions. Only databases positively created by that rehearsal are eligible for cleanup. Single-file, database and table archive layouts can be rehearsed when their SQL passes the isolation checks. The validator is deliberately conservative: dynamic SQL, server-level statements and some otherwise valid qualified SQL may be refused. File imports disable native client shell/source/connect commands. Unsupported SQL must not be bypassed merely to obtain a passing result.

Rehearsal checks expected database/table/view objects; it does not claim application behavior, all row values, server accounts, grants, or production compatibility were verified. A cleanup warning remains visible even when object verification passed. If a process dies, inspect its recorded scratch mapping and interruption evidence before manually removing anything on the recovery server.

Advanced production restore is a separate administrator action with its own warning acknowledgment and a fresh destination-specific confirmation. Rehearsal never automatically invokes it. Pair-level verified-artifact freshness and required-destination policy are described in [Operations overview](OPERATIONS_OVERVIEW.md); they are separate from rehearsal confidence.
