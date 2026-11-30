import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UnauthorizedException } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { Test } from '@nestjs/testing';
import { SystemService } from '../src/system/system.service';
import { DatabaseService } from '../src/database/database.service';
import { AuthService } from '../src/auth/auth.service';
import { ProtectionService } from '../src/backup/protection.service';
import { ExecutionStore } from '../src/backup/execution.store';
import { ExecutionService } from '../src/backup/execution.service';
import { MetricsService, renderPrometheus } from '../src/system/metrics.service';
import { MetricsController } from '../src/system/metrics.controller';

jest.setTimeout(60000);

describe('Prometheus metrics', () => {
  let directory: string; let previous: string | undefined;
  let database: DatabaseService; let metrics: MetricsService; let queue: ExecutionService;
  const now = new Date('2026-10-31T12:00:00Z');

  beforeEach(async () => {
    previous = process.env.DATA_DIR; directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-metrics-')); process.env.DATA_DIR = directory;
    database = new DatabaseService(); await database.onModuleInit();
    queue = new ExecutionService(new ExecutionStore(database));
    metrics = new MetricsService(database, new ProtectionService(database), { getAppVersion: () => '9.8.7' } as any);
    const db = database.db; const stamp = now.toISOString();
    db.prepare('INSERT INTO users(id,username,password_hash,role,created_at) VALUES (?,?,?,?,?)').run('admin','admin','dummy','admin',stamp);
    db.prepare('INSERT INTO database_connections(id,name,engine,host,port,username,password_enc,database_name,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run('c','source','mysql','localhost',3306,'u','encrypted','db',stamp);
    for (const id of ['s1','s2']) db.prepare('INSERT INTO storage_targets(id,name,type,config_enc,created_at) VALUES (?,?,?,?,?)').run(id,id,'local','encrypted',stamp);
    db.prepare('INSERT INTO backup_jobs(id,name,database_connection_id,storage_target_id,cron_expression,filename_prefix,database_scope,database_names,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run('j','Nightly "main"\nline','c','s1','0 0 * * *','backup','selected','["db"]','2026-10-29T00:00:00Z');
    db.prepare('INSERT INTO backup_job_connections(job_id,connection_id,database_names,position) VALUES (?,?,?,?)').run('j','c','["db"]',0);
    for (const [position,id] of ['s1','s2'].entries()) db.prepare('INSERT INTO backup_job_storages(job_id,storage_target_id,position) VALUES (?,?,?)').run('j',id,position);
    // s1: verified one hour ago (fresh). s2: verified three days ago (stale).
    for (const [id,target,finished] of [['fresh','s1','2026-10-31T11:00:00Z'],['old','s2','2026-10-28T12:00:00Z']]) db.prepare('INSERT INTO backup_runs(id,job_id,status,started_at,finished_at,database_connection_id,storage_target_id,database_scope,database_names,backup_layout,backup_objects,insert_mode,compression,backup_encryption,verification_status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,'j','success',finished,finished,'c',target,'selected','["db"]','single','{"views":true,"routines":true,"triggers":true,"events":true}','extended','gzip','none','passed');
    for (const [id,status] of [['o1','pending'],['o2','pending'],['o3','retrying'],['o4','exhausted'],['o5','delivered']]) db.prepare("INSERT INTO notification_outbox(id,event_id,kind,payload_json,status,next_attempt_at,created_at) VALUES (?,?,?,'{}',?,?,?)").run(id,`event-${id}`,'execution_failed',status,stamp,stamp);
    for (const result of ['succeeded','succeeded','failed','rejected']) database.appendAudit({ userId: 'admin', actorName: 'admin', action: 'backup.restore', entityType: 'backup_run', entityId: 'fresh', metadata: { result } } as any);
    database.appendAudit({ userId: 'admin', actorName: 'admin', action: 'backup.restore', entityType: 'backup_run', entityId: 'fresh', metadata: { method: 'POST', status: 403 }, outcome: 'failure' } as any);
    for (const [id,status] of [['r1','passed'],['r2','failed'],['r3','running']]) db.prepare('INSERT INTO artifact_rehearsals(id,backup_run_id,recovery_connection_id,actor_id,status,started_at) VALUES (?,?,?,?,?,?)').run(id,'fresh','c','admin',status,stamp);
    db.prepare("UPDATE artifact_rehearsals SET finished_at=? WHERE status<>'running'").run(stamp);
  });
  afterEach(() => { database.onModuleDestroy(); if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous; fs.rmSync(directory,{recursive:true,force:true}); });

  function sample(text: string, name: string, labels = '') {
    const line = text.split('\n').find(row => row.startsWith(`${name}${labels} `) || (!labels && row.startsWith(`${name} `)));
    return line === undefined ? undefined : Number(line.slice(line.lastIndexOf(' ') + 1));
  }

  it('renders the Prometheus text exposition format with escaped labels', () => {
    const text = renderPrometheus([{ name: 'vaultback_example', help: 'Line one\nwith \\ slash', type: 'gauge', samples: [{ labels: { name: 'a "quoted"\nname\\' }, value: 2 }, { value: 1.5 }] }]);
    expect(text).toBe('# HELP vaultback_example Line one\\nwith \\\\ slash\n# TYPE vaultback_example gauge\nvaultback_example{name="a \\"quoted\\"\\nname\\\\"} 2\nvaultback_example 1.5\n');
  });

  it('reports queue depth, pair status, outbox, verification age, restores, rehearsals and build info', () => {
    queue.enqueue('j','manual',{userId:'admin'});
    database.db.prepare('UPDATE backup_executions SET queued_at=?').run('2026-10-31T11:50:00Z');
    const text = metrics.render(now);
    expect(text.endsWith('\n')).toBe(true);
    expect(text).toContain('# TYPE vaultback_build_info gauge');
    expect(text).toMatch(/vaultback_build_info\{version="9\.8\.7",node_version="v[^"]+"\} 1/);
    expect(sample(text,'vaultback_execution_queue_depth')).toBe(2);
    expect(sample(text,'vaultback_execution_pairs','{status="queued"}')).toBe(2);
    expect(sample(text,'vaultback_execution_pairs','{status="running"}')).toBe(0);
    expect(sample(text,'vaultback_protection_pairs','{freshness="fresh"}')).toBe(1);
    expect(sample(text,'vaultback_protection_pairs','{freshness="stale"}')).toBe(1);
    expect(sample(text,'vaultback_protection_pairs','{freshness="grace"}')).toBe(0);
    expect(sample(text,'vaultback_protection_stale_pairs')).toBe(1);
    expect(sample(text,'vaultback_protection_missed_start_pairs')).toBe(0);
    expect(sample(text,'vaultback_notification_outbox','{status="pending"}')).toBe(2);
    expect(sample(text,'vaultback_notification_outbox','{status="retrying"}')).toBe(1);
    expect(sample(text,'vaultback_notification_outbox','{status="exhausted"}')).toBe(1);
    expect(sample(text,'vaultback_pair_last_verified_age_seconds','{schedule_id="j",connection_id="c",storage_target_id="s1"}')).toBe(3600);
    expect(sample(text,'vaultback_pair_last_verified_age_seconds','{schedule_id="j",connection_id="c",storage_target_id="s2"}')).toBe(3 * 86400);
    expect(text).toContain('vaultback_schedule_info{schedule_id="j",name="Nightly \\"main\\"\\nline"} 1');
    expect(sample(text,'vaultback_restores_total','{result="succeeded"}')).toBe(2);
    expect(sample(text,'vaultback_restores_total','{result="failed"}')).toBe(1);
    expect(sample(text,'vaultback_restores_total','{result="rejected"}')).toBe(1);
    expect(sample(text,'vaultback_rehearsals_total','{kind="artifact",result="passed"}')).toBe(1);
    expect(sample(text,'vaultback_rehearsals_total','{kind="artifact",result="failed"}')).toBe(1);
    expect(sample(text,'vaultback_rehearsals_total','{kind="pitr",result="passed"}')).toBe(0);
    expect(sample(text,'vaultback_metrics_pair_series_truncated')).toBe(0);
    // Every sample line belongs to a declared family, and no family is declared twice.
    const declared = text.split('\n').filter(line => line.startsWith('# TYPE ')).map(line => line.split(' ')[2]);
    expect(new Set(declared).size).toBe(declared.length);
    for (const line of text.split('\n').filter(row => row && !row.startsWith('#'))) expect(declared).toContain(line.split(/[{ ]/)[0]);
  });

  it('caps per-pair series so label cardinality stays bounded', () => {
    const limited = new MetricsService(database, new ProtectionService(database), { getAppVersion: () => '1' } as any);
    limited.maxPairSeries = 1;
    const text = limited.render(now);
    expect(text.split('\n').filter(line => line.startsWith('vaultback_pair_last_verified_age_seconds{'))).toHaveLength(1);
    expect(sample(text,'vaultback_metrics_pair_series_truncated')).toBe(1);
  });

  it('resolves through Nest dependency injection with only its service dependencies', async () => {
    const moduleRef = await Test.createTestingModule({ providers: [MetricsService, { provide: DatabaseService, useValue: database }, { provide: ProtectionService, useValue: new ProtectionService(database) }, { provide: SystemService, useValue: { getAppVersion: () => '1' } }] }).compile();
    expect(moduleRef.get(MetricsService).render(now)).toContain('vaultback_build_info');
    await moduleRef.close();
  });
  it('requires an API token or session and accepts a read-scope token', async () => {
    const auth = new AuthService(database);
    database.db.prepare("UPDATE users SET password_hash=? WHERE id='admin'").run(await bcrypt.hash('owner-password-123', 4));
    const created = await auth.createApiToken('admin', { name: 'prometheus', scope: 'read', expiresInDays: 30, password: 'owner-password-123' } as any);
    const controller = new MetricsController(auth, metrics);
    const request = (headers: Record<string, string>) => ({ cookies: {}, headers, method: 'GET', query: {}, ip: '203.0.113.9' } as any);
    expect(() => controller.scrape(request({}))).toThrow(UnauthorizedException);
    expect(() => controller.scrape(request({ authorization: 'Bearer vbt_not-a-real-token' }))).toThrow(UnauthorizedException);
    expect(controller.scrape(request({ authorization: `Bearer ${created.token}` }))).toContain('vaultback_build_info');
  });
});
