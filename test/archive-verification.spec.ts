import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { DatabaseService } from '../src/database/database.service';
import { BackupService } from '../src/backup/backup.service';
import { ProtectionService } from '../src/backup/protection.service';

const HEADER = '-- MariaDB dump 10.19  Distrib 11.8.6-MariaDB\n--\n-- Host: localhost    Database: app\n';
const BODY = 'CREATE TABLE `t` (`id` int);\nINSERT INTO `t` VALUES (1),(2);\n';
const MARKER = '-- Dump completed on 2026-11-26 10:00:00\n';

describe('archive verification at backup time', () => {
  let database: DatabaseService; let backups: any; let directory: string; let previous: string | undefined;
  beforeEach(async () => {
    previous = process.env.DATA_DIR; directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-verify-')); process.env.DATA_DIR = directory;
    database = new DatabaseService(); await database.onModuleInit();
    backups = new BackupService(database, {} as any, {} as any, {} as any);
  });
  afterEach(() => { database.onModuleDestroy(); if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous; fs.rmSync(directory, { recursive: true, force: true }); });

  const write = (name: string, content: string | Buffer) => { const file = path.join(directory, name); fs.writeFileSync(file, content); return file; };
  const workDir = () => fs.mkdtempSync(path.join(directory, 'work-'));

  it('passes a plain dump only when the end-of-dump marker is present', async () => {
    const complete = write('complete.sql', HEADER + BODY + MARKER);
    await expect(backups.verifyArtifact(complete, 'none', false, workDir())).resolves.toMatchObject({ status: 'passed' });
    const truncated = write('truncated.sql', HEADER + BODY);
    const result = await backups.verifyArtifact(truncated, 'none', false, workDir());
    expect(result.status).toBe('header-readable');
    expect(result.message).toMatch(/end-of-dump marker/i);
  });

  it('checks the end-of-dump marker after decompressing gzip', async () => {
    await expect(backups.verifyArtifact(write('ok.sql.gz', gzipSync(HEADER + BODY + MARKER)), 'gzip', false, workDir())).resolves.toMatchObject({ status: 'passed' });
    await expect(backups.verifyArtifact(write('short.sql.gz', gzipSync(HEADER + BODY)), 'gzip', false, workDir())).resolves.toMatchObject({ status: 'header-readable' });
  });

  it('checks every ZIP entry CRC and the marker in every SQL entry', async () => {
    const first = write('a.sql', HEADER + BODY + MARKER);
    // View definitions are appended after the native dump wrote its marker.
    const objects = write('objects.sql', HEADER + MARKER + '/*!50001 CREATE VIEW `v` AS select 1 */;\n');
    const zip = path.join(directory, 'ok.zip');
    await backups.writeZip([{ name: 'app/t.sql', path: first }, { name: 'app/_database-objects.sql', path: objects }], zip);
    const passed = await backups.verifyArtifact(zip, 'zip', false, workDir());
    expect(passed.status).toBe('passed');
    expect(passed.message).toMatch(/2 ZIP entr/i);

    const partial = write('partial.sql', HEADER + BODY);
    const incomplete = path.join(directory, 'incomplete.zip');
    await backups.writeZip([{ name: 'app/t.sql', path: first }, { name: 'app/u.sql', path: partial }], incomplete);
    const readable = await backups.verifyArtifact(incomplete, 'zip', false, workDir());
    expect(readable.status).toBe('header-readable');
    expect(readable.message).toContain('app/u.sql');

    // Corrupt the CRC recorded in the central directory for the second entry.
    const bytes = fs.readFileSync(zip); const central = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    bytes.writeUInt32LE((bytes.readUInt32LE(central + 16) ^ 0xffffffff) >>> 0, central + 16);
    const corrupt = write('corrupt.zip', bytes);
    await expect(backups.verifyArtifact(corrupt, 'zip', false, workDir())).rejects.toThrow(/CRC/);
  });

  it('does not count a header-readable run as fresh protection', () => {
    const db = database.db; const now = new Date('2026-10-31T12:00:00Z'); const stamp = now.toISOString();
    db.prepare('INSERT INTO database_connections(id,name,engine,host,port,username,password_enc,database_name,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run('c', 'source', 'mysql', 'localhost', 3306, 'u', 'encrypted', 'db', stamp);
    db.prepare('INSERT INTO storage_targets(id,name,type,config_enc,created_at) VALUES (?,?,?,?,?)').run('s1', 's1', 'local', 'encrypted', stamp);
    db.prepare('INSERT INTO backup_jobs(id,name,database_connection_id,storage_target_id,cron_expression,filename_prefix,database_scope,database_names,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run('j', 'job', 'c', 's1', '0 0 * * *', 'backup', 'selected', '["db"]', '2026-10-01T00:00:00Z');
    db.prepare('INSERT INTO backup_job_connections(job_id,connection_id,database_names,position) VALUES (?,?,?,?)').run('j', 'c', '["db"]', 0);
    db.prepare('INSERT INTO backup_job_storages(job_id,storage_target_id,position) VALUES (?,?,?)').run('j', 's1', 0);
    db.prepare('INSERT INTO backup_runs(id,job_id,status,started_at,finished_at,database_connection_id,storage_target_id,database_scope,database_names,backup_layout,backup_objects,insert_mode,compression,backup_encryption,verification_status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('r', 'j', 'success', '2026-10-31T11:00:00Z', '2026-10-31T11:00:00Z', 'c', 's1', 'selected', '["db"]', 'single', '{"views":true,"routines":true,"triggers":true,"events":true}', 'extended', 'gzip', 'none', 'header-readable');
    const [assessment] = new ProtectionService(database).assess(now);
    expect(assessment.latestVerifiedRunId).toBeNull();
    expect(assessment.freshnessStatus).not.toBe('fresh');
  });
});
